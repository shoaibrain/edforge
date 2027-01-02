import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, forEachQueryPage, queryEveryPage } from '@app/common-utils';
import type {
  CreateNoticeDto,
  NoticeAudience,
  NoticeListDto,
  NoticeListQueryDto,
  NoticeReceiptsDto,
  NoticeResponseDto,
  NoticeStatus,
  UpdateNoticeDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { PeopleTagsService } from '../people-tags/people-tags.service';
import { PeopleGroupsService } from '../people-tags/people-groups.service';
import { NoticeAnnouncerService } from './notice-announcer.service';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { noticeGoLiveItem } from './notice-go-live';
import { onlyOwnClassrooms, ownClassItem, teacherNoticesOn } from '../common/teacher-class-audience';
import { reviewLocked } from '../common/guards/read-only-access.guard';
import { authorStamp, type AuthorStamp } from '../common/author-stamp';
import { IdentityClientService } from '../common/services/identity-client.service';

export interface NoticeEntity extends BaseEntity, AuthorStamp {
  entityType: 'NOTICE';
  gsi1pk: string;
  /** `NOTICE#{publishAt ?? createdAt}#{noticeId}`: readers' lists are one range up to now. */
  gsi1sk: string;
  noticeId: string;
  schoolId: string;
  title: string;
  body: string;
  audience: NoticeAudience;
  gradeLevels?: string[];
  sectionIds?: string[];
  tagIds?: string[];
  groupIds?: string[];
  /**
   * The tag and group filters' current audience: one NOTICE_AUDIENCE row per
   * student under this generation, written before the notice names it. Rows
   * of other generations are stale and ignored.
   */
  audienceGen?: string;
  audienceStudentCount?: number;
  status: NoticeStatus;
  publishAt?: string;
  expiresAt?: string;
  requiresAck: boolean;
  /** #2379 — the classroom stream takes comments under this notice. */
  allowComments?: boolean;
  isActive: boolean;
}

export interface NoticeAudienceEntity extends BaseEntity {
  entityType: 'NOTICE_AUDIENCE';
  noticeId: string;
  schoolId: string;
  gen: string;
  studentId: string;
}

export interface NoticeReadEntity extends BaseEntity {
  entityType: 'NOTICE_READ';
  noticeId: string;
  schoolId: string;
  userId: string;
  role?: string;
  readAt: string;
  acknowledgedAt?: string;
}

/** Roles that post and edit notices and see who read them. */
export const MANAGER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff']);
/** A reader's list reaches this far back; older notices stay readable by id. */
const READER_WINDOW_DAYS = 90;
const MAX_PAGES = 10;
/** A notice item stays far under the 400 KB item limit at this many 36-character ids. */
const MAX_AUDIENCE_STUDENTS = 3000;

type Caller =
  | { kind: 'manager' | 'teacher' | 'staff'; scope: DataScope; role?: string }
  | { kind: 'family'; scope: DataScope; role?: string; studentIds: string[] };

/** What a family reader's linked students are in: their grades and current classrooms. */
type FamilyReach = { gradeLevels: Set<string>; sectionIds: Set<string> };

/**
 * #1779 — a school's notice board. Managers post notices to the whole school,
 * its staff or its families (optionally only some grades or classrooms), now
 * or from a later time, with an optional expiry and acknowledgement. Staff
 * read every published notice; guardians and students only those meant for
 * a child they are linked to. A notice the caller may not read is 404, so ids
 * cannot be probed. Off (404) until `acadNotices` is on. With
 * `acadTeacherNotices` (#2423) a teacher also posts, to the families of their
 * own classrooms only, and edits, withdraws and sees receipts of their own.
 */
@Injectable()
export class NoticesService {
  private readonly logger = new Logger(NoticesService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly peopleTags: PeopleTagsService,
    private readonly peopleGroups: PeopleGroupsService,
    private readonly announcer: NoticeAnnouncerService,
    private readonly identityClient?: IdentityClientService,
  ) {}

  /** #2395 — not injected; tests replace it. */
  isReviewLocked: (jwt: string) => Promise<boolean> = reviewLocked;

  /** #2395: a review account never sees who a tag- or group-aimed notice reached (tags may be welfare tags). */
  private async managerView(n: NoticeEntity, context: RequestContext): Promise<boolean> {
    return !((n.tagIds || n.groupIds) && (await this.isReviewLocked(context.jwtToken)));
  }

  async create(schoolId: string, dto: CreateNoticeDto, context: RequestContext): Promise<NoticeResponseDto> {
    await this.assertOn(context);
    const author = await this.requireAuthor(schoolId, context);
    if (author.kind === 'teacher') assertTeacherAudience(dto.audience, dto, author.scope);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();
    const noticeId = randomUUID();
    const status: NoticeStatus = dto.publish ? 'published' : 'draft';
    const publishAt = dto.publishAt ?? (dto.publish ? now : undefined);
    const stamp = await authorStamp(this.identityClient, context, () => author.role ?? context.role);
    const row: NoticeEntity = {
      ...stamp,
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.notice(schoolId, noticeId),
      entityType: 'NOTICE',
      gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      gsi1sk: sortKey(publishAt ?? now, noticeId),
      noticeId,
      schoolId,
      title: dto.title,
      body: dto.body,
      audience: dto.audience,
      ...(dto.gradeLevels && { gradeLevels: dto.gradeLevels }),
      ...(dto.sectionIds && { sectionIds: dto.sectionIds }),
      ...(dto.tagIds && { tagIds: dto.tagIds }),
      ...(dto.groupIds && { groupIds: dto.groupIds }),
      status,
      ...(publishAt && { publishAt }),
      ...(dto.expiresAt && { expiresAt: dto.expiresAt }),
      requiresAck: dto.requiresAck ?? false,
      ...(dto.allowComments && { allowComments: true }),
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    if (row.expiresAt && row.expiresAt <= (row.publishAt ?? now)) {
      throw new BadRequestException({ code: 'NOTICE_EXPIRES_BEFORE_PUBLISH', message: 'A notice must expire after it is published' });
    }
    await this.writeAudience(client, row, await this.resolveAudience(row, context), context);
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }, ...this.goLive(row, now)], [{
      schoolId, action: status === 'published' ? 'NOTICE_PUBLISHED' : 'NOTICE_CREATED', target: { type: 'notice', id: noticeId },
      after: auditView(row),
    }]);
    if (status === 'published') await this.announcer.announce(row, context);
    return toDto(row, undefined, true);
  }

  /**
   * The outbox write that announces a scheduled family notice when it goes
   * live, in the same transaction as the notice. Written when the notice
   * becomes published or its time changes; the job reads the notice as it
   * stands then, so edits are picked up and a withdrawal cancels the send.
   */
  private goLive(next: NoticeEntity, nowIso: string, before?: NoticeEntity) {
    if (next.status !== 'published' || next.audience === 'staff' || !next.publishAt || next.publishAt <= nowIso) return [];
    if (before && before.status === 'published' && before.publishAt === next.publishAt) return [];
    return [new AcademicsOutbox(this.dynamoDb).transactPut(noticeGoLiveItem(next.tenantId, { schoolId: next.schoolId, noticeId: next.noticeId, publishAt: next.publishAt }, new Date(nowIso)))];
  }

  async update(schoolId: string, noticeId: string, dto: UpdateNoticeDto, context: RequestContext): Promise<NoticeResponseDto> {
    await this.assertOn(context);
    const author = await this.requireAuthor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const notice = await this.load(client, schoolId, noticeId, context);
    const now = new Date().toISOString();
    if (author.kind === 'teacher' && notice.createdBy !== context.userId) {
      if (!isPublishedBy(notice, now)) throw notFound(noticeId);
      throw new ForbiddenException({ code: 'NOTICE_TEACHER_OWN_ONLY', message: 'A teacher edits only the notices they wrote', meta: { noticeId } });
    }

    let status = notice.status;
    if (dto.action === 'publish') {
      if (status === 'published') throw statusConflict(noticeId, status, 'published');
      status = 'published';
    } else if (dto.action === 'withdraw') {
      if (status !== 'published') throw statusConflict(noticeId, status, 'withdrawn');
      status = 'withdrawn';
    }

    const next: NoticeEntity = { ...notice, status, updatedAt: now, updatedBy: context.userId, version: notice.version + 1 };
    if (dto.title !== undefined) next.title = dto.title;
    if (dto.body !== undefined) next.body = dto.body;
    if (dto.audience !== undefined) next.audience = dto.audience;
    if (dto.requiresAck !== undefined) next.requiresAck = dto.requiresAck;
    if (dto.allowComments !== undefined) next.allowComments = dto.allowComments;
    if (dto.gradeLevels !== undefined) setOrDrop(next, 'gradeLevels', dto.gradeLevels);
    if (dto.sectionIds !== undefined) setOrDrop(next, 'sectionIds', dto.sectionIds);
    if (dto.tagIds !== undefined) setOrDrop(next, 'tagIds', dto.tagIds);
    if (dto.groupIds !== undefined) setOrDrop(next, 'groupIds', dto.groupIds);
    if (dto.expiresAt !== undefined) setOrDrop(next, 'expiresAt', dto.expiresAt);
    if (dto.publishAt !== undefined) next.publishAt = dto.publishAt;
    // Publishing a draft that has no time of its own makes it visible now.
    if (dto.action === 'publish' && !next.publishAt) next.publishAt = now;
    next.gsi1sk = sortKey(next.publishAt ?? notice.createdAt, noticeId);

    if (next.audience === 'staff' && (next.gradeLevels || next.sectionIds || next.tagIds || next.groupIds)) {
      throw new BadRequestException({ code: 'NOTICE_STAFF_NOT_NARROWED', message: 'A staff notice has no grade or classroom filter' });
    }
    if (next.expiresAt && next.expiresAt <= (next.publishAt ?? now)) {
      throw new BadRequestException({ code: 'NOTICE_EXPIRES_BEFORE_PUBLISH', message: 'A notice must expire after it is published' });
    }
    // Withdrawing or rewording stays open to a teacher who no longer teaches the classroom; reaching anyone new does not.
    const audienceTouched = dto.action === 'publish' || dto.audience !== undefined || dto.gradeLevels !== undefined
      || dto.sectionIds !== undefined || dto.tagIds !== undefined || dto.groupIds !== undefined;
    if (author.kind === 'teacher' && audienceTouched) assertTeacherAudience(next.audience, next, author.scope);
    // Tag and group members are taken again when the notice is published or its filters change.
    const retarget = dto.action === 'publish' || dto.tagIds !== undefined || dto.groupIds !== undefined;
    if (retarget) await this.writeAudience(client, next, await this.resolveAudience(next, context), context);

    const action = dto.action === 'publish' ? 'NOTICE_PUBLISHED' : dto.action === 'withdraw' ? 'NOTICE_WITHDRAWN' : 'NOTICE_UPDATED';
    try {
      await this.audit.commit(client, context, [{
        Put: {
          TableName: this.dynamoDb.getTableName(),
          Item: next,
          ConditionExpression: 'attribute_exists(entityKey) AND #version = :v',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':v': dto.version },
        },
      }, ...this.goLive(next, now, notice)], [{ schoolId, action, target: { type: 'notice', id: noticeId }, before: auditView(notice), after: auditView(next) }]);
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'NOTICE_CHANGED', message: 'The notice changed meanwhile; read it again and retry', meta: { noticeId } });
      }
      throw error;
    }
    if (retarget) await this.pruneAudience(client, next, context);
    // A scheduled notice moved to now or earlier is live at once and has no go-live job to announce it.
    const wentLive = notice.status === 'published' && !!notice.publishAt && notice.publishAt > now && (!next.publishAt || next.publishAt <= now);
    if (dto.action === 'publish' || wentLive) await this.announcer.announce(next, context);
    return toDto(next, undefined, true);
  }

  /**
   * `mine`: the published notices the caller may read, newest first, from the
   * last 90 days. `manage` (managers only): every notice, drafts, scheduled
   * and withdrawn ones included.
   */
  async list(query: NoticeListQueryDto, context: RequestContext): Promise<NoticeListDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(query.schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    if (query.view === 'manage') {
      const teacher = caller.kind === 'teacher' && await teacherNoticesOn(context.tenantId);
      if (caller.kind !== 'manager' && !teacher) {
        throw new ForbiddenException({ code: 'NOTICE_MANAGERS_ONLY', message: 'Only notice managers see drafts and withdrawn notices' });
      }
      const { rows, partial } = await this.range(client, query.schoolId, context.tenantId, GSIKeyBuilder.entitySort('NOTICE', ''), GSIKeyBuilder.entitySort('NOTICE', '~'));
      const mine = teacher ? rows.filter((n) => n.createdBy === context.userId) : rows;
      const review = mine.some((n) => n.tagIds || n.groupIds) && (await this.isReviewLocked(context.jwtToken));
      return { items: mine.map((n) => toDto(n, undefined, !(review && (n.tagIds || n.groupIds)))), ...(partial && { partial: true }) };
    }

    // The range ends at now, so a notice scheduled for later is not read at all.
    const lo = sortKey(new Date(Date.parse(now) - READER_WINDOW_DAYS * 86_400_000).toISOString(), '');
    const hi = GSIKeyBuilder.entitySort('NOTICE', `${now}~`);
    const { rows, partial } = await this.range(client, query.schoolId, context.tenantId, lo, hi);
    const live = rows.filter((n) => isLive(n, now));
    const reach = caller.kind === 'family' && live.some((n) => n.gradeLevels || n.sectionIds)
      ? await this.familyReach(client, caller.studentIds, query.schoolId, context, now)
      : undefined;
    const targeted = caller.kind === 'family' ? await this.targetedNotices(client, live, caller.studentIds, context) : undefined;
    const visible = live.filter((n) => canRead(caller, n, reach, targeted));
    const receipts = await this.receiptsFor(client, query.schoolId, visible.map((n) => n.noticeId), context);
    return { items: visible.map((n) => toDto(n, receipts.get(n.noticeId))), ...(partial && { partial: true }) };
  }

  /** One notice. Reading a published notice records the caller's read receipt. */
  async get(schoolId: string, noticeId: string, context: RequestContext): Promise<NoticeResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const notice = await this.load(client, schoolId, noticeId, context);
    const now = new Date().toISOString();
    const own = await this.ownTeacherNotice(caller, notice, context);
    if (!own) await this.assertReadable(client, caller, notice, context, now);
    const manager = own || (caller.kind === 'manager' && (await this.managerView(notice, context)));
    if (!isPublishedBy(notice, now)) return toDto(notice, undefined, manager);
    const receipt = await this.recordReceipt(client, notice, caller, context, now, false);
    return toDto(notice, receipt, manager);
  }

  /** Acknowledges a notice that asks for it. A repeat answers the first acknowledgement. */
  async acknowledge(schoolId: string, noticeId: string, context: RequestContext): Promise<NoticeResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const notice = await this.load(client, schoolId, noticeId, context);
    const now = new Date().toISOString();
    await this.assertReadable(client, caller, notice, context, now);
    if (!isPublishedBy(notice, now)) throw notFound(noticeId);
    if (!notice.requiresAck) {
      throw new BadRequestException({ code: 'NOTICE_NO_ACK', message: 'This notice does not ask for acknowledgement', meta: { noticeId } });
    }
    const receipt = await this.recordReceipt(client, notice, caller, context, now, true);
    return toDto(notice, receipt);
  }

  /** Who read and acknowledged a notice: managers, and with `acadTeacherNotices` a teacher for their own class notice. */
  async receipts(schoolId: string, noticeId: string, context: RequestContext): Promise<NoticeReceiptsDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const teacher = caller.kind === 'teacher' && await teacherNoticesOn(context.tenantId);
    if (caller.kind !== 'manager' && !teacher) throw managersOnly();
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const notice = await this.load(client, schoolId, noticeId, context);
    if (teacher && !ownClassItem(notice, caller.scope, context.userId)) throw managersOnly();
    if (!(await this.managerView(notice, context))) {
      throw new ForbiddenException({ code: 'READ_ONLY_HIDDEN', message: 'A review account cannot open this.' });
    }
    const rows = await queryEveryPage<NoticeReadEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<NoticeReadEntity>(client, context.tenantId, EntityKeyBuilder.noticeReadPrefix(schoolId, noticeId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const items = rows
      .filter((r) => r.entityType === 'NOTICE_READ')
      .sort((a, b) => a.readAt.localeCompare(b.readAt))
      .map((r) => ({ userId: r.userId, ...(r.role && { role: r.role }), readAt: r.readAt, ...(r.acknowledgedAt && { acknowledgedAt: r.acknowledgedAt }) }));
    return { noticeId, readCount: items.length, acknowledgedCount: items.filter((r) => r.acknowledgedAt).length, items };
  }

  /**
   * Stores the students the tag and group filters reach now, resolved as the
   * manager who saves the notice: a tag or group they cannot see is 404, and a
   * group's rule is read on this day. Families are matched against this list,
   * so they never need to read tags or groups themselves.
   */
  private async resolveAudience(n: NoticeEntity, context: RequestContext): Promise<string[]> {
    if (!n.tagIds && !n.groupIds) {
      delete n.audienceGen;
      delete n.audienceStudentCount;
      return [];
    }
    const ids = n.tagIds ? await this.peopleTags.tagStudentIds(n.schoolId, n.tagIds, context) : new Set<string>();
    for (const groupId of n.groupIds ?? []) {
      for (const id of await this.peopleGroups.resolveGroupStudentIds(n.schoolId, groupId, context)) ids.add(id);
    }
    if (ids.size > MAX_AUDIENCE_STUDENTS) {
      throw new BadRequestException({ code: 'NOTICE_AUDIENCE_TOO_LARGE', message: `Tag and group filters can reach at most ${MAX_AUDIENCE_STUDENTS} students; send to the whole school instead`, meta: { students: ids.size } });
    }
    n.audienceGen = randomUUID();
    n.audienceStudentCount = ids.size;
    return [...ids].sort();
  }

  /** Writes this generation's audience rows before the notice that names it is saved. */
  private async writeAudience(client: DynamoDBDocumentClient, n: NoticeEntity, studentIds: string[], context: RequestContext): Promise<void> {
    if (!n.audienceGen || studentIds.length === 0) return;
    const now = new Date().toISOString();
    const gen = n.audienceGen;
    await this.dynamoDb.batchWriteItems(client, studentIds.map((studentId) => ({
      PutRequest: {
        Item: {
          tenantId: context.tenantId,
          entityKey: EntityKeyBuilder.noticeAudience(n.schoolId, n.noticeId, gen, studentId),
          entityType: 'NOTICE_AUDIENCE',
          noticeId: n.noticeId, schoolId: n.schoolId, gen, studentId,
          createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
        } satisfies NoticeAudienceEntity,
      },
    })));
  }

  /** Deletes audience rows of earlier generations; they are already ignored, so a failure here only leaves garbage. */
  private async pruneAudience(client: DynamoDBDocumentClient, n: NoticeEntity, context: RequestContext): Promise<void> {
    try {
      const rows = await queryEveryPage<NoticeAudienceEntity>(async (startKey, pageSize) => {
        const r = await this.dynamoDb.query<NoticeAudienceEntity>(client, context.tenantId, EntityKeyBuilder.noticeAudiencePrefix(n.schoolId, n.noticeId), undefined, undefined, undefined, pageSize, startKey);
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      });
      const stale = rows.filter((r) => r.gen !== n.audienceGen);
      if (stale.length > 0) {
        await this.dynamoDb.batchWriteItems(client, stale.map((r) => ({ DeleteRequest: { Key: { tenantId: context.tenantId, entityKey: r.entityKey } } })));
      }
    } catch (error) {
      this.logger.warn(`Stale audience rows of notice ${n.noticeId} not pruned: ${(error as Error).message}`);
    }
  }

  /** The tag or group notices that reach one of these students under their current generation. */
  private async targetedNotices(client: DynamoDBDocumentClient, notices: NoticeEntity[], studentIds: string[], context: RequestContext): Promise<Set<string>> {
    const keys = notices
      .filter((n) => (n.tagIds || n.groupIds) && n.audienceGen)
      .flatMap((n) => studentIds.map((studentId) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.noticeAudience(n.schoolId, n.noticeId, n.audienceGen!, studentId) })));
    if (keys.length === 0) return new Set();
    const rows = await this.dynamoDb.batchGetItems<NoticeAudienceEntity>(client, keys);
    return new Set(rows.filter((r) => r.entityType === 'NOTICE_AUDIENCE').map((r) => r.noticeId));
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadNotices', context.tenantId))) {
      throw new NotFoundException({ code: 'NOTICES_DISABLED', message: 'The notice board is not turned on for this school' });
    }
  }

  private async callerFor(schoolId: string, context: RequestContext): Promise<Caller> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (scope.type === 'student' || role === 'Parent' || role === 'Student') {
      return { kind: 'family', scope, role, studentIds: scope.studentIds ?? [] };
    }
    if (role && MANAGER_ROLES.has(role)) return { kind: 'manager', scope, role };
    if (role === 'Teacher' && scope.type === 'section') return { kind: 'teacher', scope, role };
    return { kind: 'staff', scope, role };
  }

  /** Managers write notices; a teacher too while `acadTeacherNotices` is on. */
  private async requireAuthor(schoolId: string, context: RequestContext): Promise<Caller> {
    const caller = await this.callerFor(schoolId, context);
    if (caller.kind === 'manager') return caller;
    if (caller.kind === 'teacher' && await teacherNoticesOn(context.tenantId)) return caller;
    throw managersOnly();
  }

  /** A teacher reads a notice they wrote in any status, as its manager would. */
  private async ownTeacherNotice(caller: Caller, notice: NoticeEntity, context: RequestContext): Promise<boolean> {
    return caller.kind === 'teacher' && notice.createdBy === context.userId && await teacherNoticesOn(context.tenantId);
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, noticeId: string, context: RequestContext): Promise<NoticeEntity> {
    const notice = await this.dynamoDb.getItem<NoticeEntity>(client, context.tenantId, EntityKeyBuilder.notice(schoolId, noticeId), true);
    if (!notice || notice.isActive === false || notice.entityType !== 'NOTICE') throw notFound(noticeId);
    return notice;
  }

  /** Managers read any notice; everyone else only a published one meant for them, else 404. */
  private async assertReadable(client: DynamoDBDocumentClient, caller: Caller, notice: NoticeEntity, context: RequestContext, now: string): Promise<void> {
    if (caller.kind === 'manager') return;
    if (!isPublishedBy(notice, now)) throw notFound(notice.noticeId);
    const reach = caller.kind === 'family' && (notice.gradeLevels || notice.sectionIds)
      ? await this.familyReach(client, caller.studentIds, notice.schoolId, context, now)
      : undefined;
    const targeted = caller.kind === 'family' ? await this.targetedNotices(client, [notice], caller.studentIds, context) : undefined;
    if (!canRead(caller, notice, reach, targeted)) throw notFound(notice.noticeId);
  }

  /** GSI1 notices of the school between two sort keys, newest first, at most 10 pages. */
  private async range(client: DynamoDBDocumentClient, schoolId: string, tenantId: string, lo: string, hi: string): Promise<{ rows: NoticeEntity[]; partial: boolean }> {
    const rows: NoticeEntity[] = [];
    let pages = 0;
    let partial = false as boolean;
    await forEachQueryPage<NoticeEntity>(async (startKey, pageSize) => {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues: { ':pk': GSIKeyBuilder.schoolScope(tenantId, schoolId), ':lo': lo, ':hi': hi },
        ScanIndexForward: false,
        Limit: pageSize,
        ExclusiveStartKey: startKey,
      }));
      return { items: (r.Items ?? []) as NoticeEntity[], lastEvaluatedKey: r.LastEvaluatedKey };
    }, (page) => {
      rows.push(...page);
      if (++pages < MAX_PAGES) return true;
      partial = true;
      return false;
    }, 200);
    return { rows: rows.filter((n) => n.entityType === 'NOTICE' && n.isActive !== false && n.schoolId === schoolId), partial };
  }

  /** The grades and classrooms, on `now`, of the family reader's students at this school. */
  private async familyReach(client: DynamoDBDocumentClient, studentIds: string[], schoolId: string, context: RequestContext, now: string): Promise<FamilyReach> {
    const reach: FamilyReach = { gradeLevels: new Set(), sectionIds: new Set() };
    const today = await this.peopleTags.schoolToday(context);
    for (const studentId of studentIds) {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      if (student?.currentGradeLevel && student.status !== 'inactive') reach.gradeLevels.add(student.currentGradeLevel);
      // GSI2's key is the bare student id, shared across tenants, so the tenant is filtered too.
      const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
        const r = await this.dynamoDb.queryGSI<SectionEnrollment>(
          client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
          'isActive = :live AND tenantId = :tenantId', { ':live': true, ':tenantId': context.tenantId },
          undefined, pageSize, true, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }, 100);
      for (const e of rows) {
        // With no start date the association began when it was written, so it has begun.
        const began = e.beginDate?.slice(0, 10);
        if (e.schoolId === schoolId && (!began || began <= today)) reach.sectionIds.add(e.sectionId);
      }
    }
    return reach;
  }

  private async receiptsFor(client: DynamoDBDocumentClient, schoolId: string, noticeIds: string[], context: RequestContext): Promise<Map<string, NoticeReadEntity>> {
    const rows = await this.dynamoDb.batchGetItems<NoticeReadEntity>(client, noticeIds.map((noticeId) => ({
      tenantId: context.tenantId, entityKey: EntityKeyBuilder.noticeRead(schoolId, noticeId, context.userId),
    })));
    return new Map(rows.filter((r) => r.entityType === 'NOTICE_READ').map((r) => [r.noticeId, r]));
  }

  /**
   * One receipt row per reader. Each time is set only if absent, so the first
   * read and the first acknowledgement stand and a repeat is a no-op.
   */
  private async recordReceipt(client: DynamoDBDocumentClient, notice: NoticeEntity, caller: Caller, context: RequestContext, now: string, ack: boolean): Promise<NoticeReadEntity> {
    const sets = [
      'entityType = if_not_exists(entityType, :type)',
      'noticeId = if_not_exists(noticeId, :noticeId)',
      'schoolId = if_not_exists(schoolId, :schoolId)',
      'userId = if_not_exists(userId, :userId)',
      'readAt = if_not_exists(readAt, :now)',
      'createdAt = if_not_exists(createdAt, :now)',
      'createdBy = if_not_exists(createdBy, :userId)',
      'updatedAt = :now',
      'updatedBy = :userId',
      '#version = if_not_exists(#version, :one)',
    ];
    const values: Record<string, unknown> = {
      ':type': 'NOTICE_READ', ':noticeId': notice.noticeId, ':schoolId': notice.schoolId, ':userId': context.userId, ':now': now, ':one': 1,
    };
    if (caller.role) {
      sets.push('#role = if_not_exists(#role, :role)');
      values[':role'] = caller.role;
    }
    if (ack) sets.push('acknowledgedAt = if_not_exists(acknowledgedAt, :now)');
    const r = await client.send(new UpdateCommand({
      TableName: this.dynamoDb.getTableName(),
      Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.noticeRead(notice.schoolId, notice.noticeId, context.userId) },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: { '#version': 'version', ...(caller.role && { '#role': 'role' }) },
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }));
    return (r.Attributes ?? { readAt: now, ...(ack && { acknowledgedAt: now }) }) as NoticeReadEntity;
  }
}

function sortKey(at: string, noticeId: string): string {
  return GSIKeyBuilder.entitySort('NOTICE', noticeId ? `${at}#${noticeId}` : at);
}

function isPublishedBy(n: NoticeEntity, now: string): boolean {
  return n.status === 'published' && !!n.publishAt && n.publishAt <= now;
}

function isLive(n: NoticeEntity, now: string): boolean {
  return isPublishedBy(n, now) && (!n.expiresAt || n.expiresAt > now);
}

function canRead(caller: Caller, n: NoticeEntity, reach: FamilyReach | undefined, targeted: Set<string> | undefined): boolean {
  if (caller.kind !== 'family') return true;
  if (n.audience === 'staff') return false;
  if (!n.gradeLevels && !n.sectionIds && !n.tagIds && !n.groupIds) return caller.studentIds.length > 0;
  if ((n.tagIds || n.groupIds) && targeted?.has(n.noticeId)) return true;
  if (!reach) return false;
  return (n.gradeLevels ?? []).some((g) => reach.gradeLevels.has(g)) || (n.sectionIds ?? []).some((s) => reach.sectionIds.has(s));
}

function setOrDrop<K extends 'gradeLevels' | 'sectionIds' | 'tagIds' | 'groupIds' | 'expiresAt'>(n: NoticeEntity, key: K, value: NoticeEntity[K] | null): void {
  if (value === null) delete n[key];
  else n[key] = value;
}

function statusConflict(noticeId: string, status: NoticeStatus, to: NoticeStatus): ConflictException {
  return new ConflictException({ code: 'NOTICE_STATUS_CONFLICT', message: `A ${status} notice cannot be ${to}`, meta: { noticeId, status } });
}

function managersOnly(): ForbiddenException {
  return new ForbiddenException({ code: 'NOTICE_MANAGERS_ONLY', message: 'Only school leaders and office staff manage notices' });
}

/** A teacher's notice goes to the families of one or more of their own classrooms and nobody else. */
function assertTeacherAudience(audience: NoticeAudience, filters: Pick<NoticeEntity, 'gradeLevels' | 'sectionIds' | 'tagIds' | 'groupIds'>, scope: DataScope): void {
  if (audience !== 'families' || !onlyOwnClassrooms(filters, scope)) {
    throw new ForbiddenException({ code: 'NOTICE_TEACHER_OWN_CLASSES_ONLY', message: 'A teacher sends notices only to the families of their own classrooms' });
  }
}

function notFound(noticeId: string): NotFoundException {
  return new NotFoundException({ code: 'NOTICE_NOT_FOUND', message: 'No such notice at this school', meta: { noticeId } });
}

function auditView(n: NoticeEntity) {
  return {
    title: n.title, audience: n.audience, status: n.status, requiresAck: n.requiresAck,
    ...(n.allowComments !== undefined && { allowComments: n.allowComments }),
    ...(n.gradeLevels && { gradeLevels: n.gradeLevels }),
    ...(n.sectionIds && { sectionIds: n.sectionIds }),
    ...(n.tagIds && { tagIds: n.tagIds }),
    ...(n.groupIds && { groupIds: n.groupIds }),
    ...(n.audienceStudentCount !== undefined && { audienceStudentCount: n.audienceStudentCount }),
    ...(n.publishAt && { publishAt: n.publishAt }),
    ...(n.expiresAt && { expiresAt: n.expiresAt }),
  };
}

function toDto(n: NoticeEntity, receipt?: Pick<NoticeReadEntity, 'readAt' | 'acknowledgedAt'>, manager = false): NoticeResponseDto {
  return {
    noticeId: n.noticeId,
    schoolId: n.schoolId,
    title: n.title,
    body: n.body,
    audience: n.audience,
    ...(n.gradeLevels && { gradeLevels: n.gradeLevels }),
    ...(n.sectionIds && { sectionIds: n.sectionIds }),
    ...(manager && n.tagIds && { tagIds: n.tagIds }),
    ...(manager && n.groupIds && { groupIds: n.groupIds }),
    ...(manager && n.audienceStudentCount !== undefined && { audienceStudentCount: n.audienceStudentCount }),
    status: n.status,
    ...(n.publishAt && { publishAt: n.publishAt }),
    ...(n.expiresAt && { expiresAt: n.expiresAt }),
    requiresAck: n.requiresAck,
    ...(n.allowComments && { allowComments: true }),
    createdBy: n.createdBy,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    version: n.version,
    ...(receipt?.readAt && { readAt: receipt.readAt }),
    ...(receipt?.acknowledgedAt && { acknowledgedAt: receipt.acknowledgedAt }),
  };
}
