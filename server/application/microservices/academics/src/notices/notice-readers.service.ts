import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import type { NoticeReadersDto, NoticeRemindResultDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import { SystemMessagesService, type SystemMessageChannel } from '../messaging/system/system-messages.service';
import { remindNotRecently } from '../messaging/system/recent-reminders';
import { NoticeAnnouncerService } from './notice-announcer.service';
import { MANAGER_ROLES, type NoticeEntity, type NoticeReadEntity } from './notices.service';
import { schoolLetsManageNotices } from './notice-manager';

export interface NoticeRemindEntity extends BaseEntity {
  entityType: 'NOTICE_REMIND';
  noticeId: string;
  schoolId: string;
  date: string;
  sentAt: string;
  count: number;
}

type Person = {
  party: string;
  kind: 'guardian' | 'student' | 'staff';
  userId: string;
  name: string;
  students?: Array<{ studentId: string; name: string }>;
  role?: string;
};

const STAFF_PAGE = 200;
const STAFF_PAGES_MAX = 15;
const SEND_CAP = 3000;
const REMIND_BODY = 'Reminder: please read this notice.';
const REMIND_ACK_BODY = 'Reminder: please read and acknowledge this notice.';

/**
 * #2369 — who has and has not read a notice, by name and count, for the staff
 * who run the notice board: leaders and office staff for any notice, and a
 * teacher for their own class notice. Families and students never see it.
 * The family audience comes from the same resolver the publish announcement
 * uses, so the people told and the people counted are the same. "Remind who
 * hasn't read" sends one system message a school day to the non-readers:
 * families in-app and push, staff in-app only (staff push stays off). Off
 * (404) until `acadNoticeReaders` is on.
 */
@Injectable()
export class NoticeReadersService {
  private readonly logger = new Logger(NoticeReadersService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identity: IdentityClientService,
    private readonly audit: AcademicAuditService,
    private readonly announcer: NoticeAnnouncerService,
    private readonly systemMessages: SystemMessagesService,
  ) {}

  async readers(schoolId: string, noticeId: string, context: RequestContext): Promise<NoticeReadersDto> {
    const notice = await this.authorize(schoolId, noticeId, context);
    const report = await this.report(notice, context);
    const date = localIsoDate(await this.identity.getTenantTimezone(context));
    const reminded = await this.dynamoDb.getItem<NoticeRemindEntity>(this.dynamoDb.getSystemClient(), context.tenantId, EntityKeyBuilder.noticeRemind(schoolId, noticeId, date));
    const view = (p: Person) => ({
      party: p.party, kind: p.kind, name: p.name,
      ...(p.students && { students: p.students }),
      ...(p.role && { role: p.role }),
    });
    const read = report.read
      .sort((a, b) => a.receipt.readAt.localeCompare(b.receipt.readAt))
      .map(({ person, receipt }) => ({ ...view(person), readAt: receipt.readAt, ...(receipt.acknowledgedAt && { acknowledgedAt: receipt.acknowledgedAt }) }));
    return {
      noticeId,
      audience: notice.audience,
      requiresAck: notice.requiresAck,
      audienceCount: read.length + report.notRead.length,
      readCount: read.length,
      notReadCount: report.notRead.length,
      acknowledgedCount: read.filter((r) => r.acknowledgedAt).length,
      read,
      notRead: report.notRead.sort((a, b) => a.name.localeCompare(b.name)).map(view),
      otherReadCount: report.otherReadCount,
      ...(reminded?.entityType === 'NOTICE_REMIND' && { remindedToday: { date: reminded.date, at: reminded.sentAt, count: reminded.count } }),
      ...(report.partial && { partial: true }),
    };
  }

  async remind(schoolId: string, noticeId: string, context: RequestContext, now: Date = new Date()): Promise<NoticeRemindResultDto> {
    const notice = await this.authorize(schoolId, noticeId, context);
    const at = now.toISOString();
    if (notice.status !== 'published' || !notice.publishAt || notice.publishAt > at || (notice.expiresAt && notice.expiresAt <= at)) {
      throw new ConflictException({ code: 'NOTICE_NOT_LIVE', message: 'Only a notice that is live now can be reminded', meta: { noticeId } });
    }
    const date = localIsoDate(await this.identity.getTenantTimezone(context), now);
    const systemClient = this.dynamoDb.getSystemClient();
    const remindKey = EntityKeyBuilder.noticeRemind(schoolId, noticeId, date);
    if (await academicFlagOn('acadFormRemind', context.tenantId)) return this.remindEachOnce(notice, date, context, now);
    const earlier = await this.dynamoDb.getItem<NoticeRemindEntity>(systemClient, context.tenantId, remindKey);
    if (earlier?.entityType === 'NOTICE_REMIND') return { status: 'already_sent', date, count: earlier.count };

    const { notRead } = await this.report(notice, context);
    const families = notRead.filter((p) => p.kind !== 'staff').map((p) => p.party);
    const staff = notRead.filter((p) => p.kind === 'staff').map((p) => p.party);
    if (families.length + staff.length === 0) return { status: 'nobody', date, count: 0 };

    const statuses: string[] = [];
    const send = async (parties: string[], tag: string, channels: SystemMessageChannel[]) => {
      for (let i = 0; i * SEND_CAP < parties.length; i++) {
        const r = await this.systemMessages.send({ tenantId: context.tenantId }, {
          schoolId, source: 'notices.reminder', dedupeKey: `${noticeId}:${date}:${tag}${i}`, category: 'notice',
          recipients: parties.slice(i * SEND_CAP, (i + 1) * SEND_CAP),
          title: notice.title.slice(0, 120), body: REMIND_BODY, link: `/notices/${noticeId}`, channels,
        }, now);
        statuses.push(r.status);
      }
    };
    await send(families, 'f', ['in_app', 'push']);
    await send(staff, 's', ['in_app']);
    if (statuses.includes('disabled')) return { status: 'disabled', date, count: 0 };

    const count = families.length + staff.length;
    const row: NoticeRemindEntity = {
      tenantId: context.tenantId, entityKey: remindKey, entityType: 'NOTICE_REMIND', noticeId, schoolId, date, sentAt: at, count,
      createdAt: at, createdBy: context.userId, updatedAt: at, updatedBy: context.userId, version: 1,
    };
    try {
      await this.audit.commit(systemClient, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }], [{
        schoolId, action: 'NOTICE_REMINDED', target: { type: 'notice', id: noticeId }, after: { date, count },
      }]);
    } catch (error) {
      // A second call that raced this one already recorded the day; the sends above were its duplicates.
      if ((error as { name?: string }).name !== 'TransactionCanceledException') throw error;
    }
    if (statuses.every((s) => s === 'duplicate')) return { status: 'already_sent', date, count };
    this.logger.log({ action: 'notices.reminded', noticeId, recipients: count });
    return { status: 'sent', date, count };
  }

  /**
   * #2421 — with `acadFormRemind` on: everyone who has not read the notice, and
   * when it asks for acknowledgement everyone who read it without
   * acknowledging, each at most once a school day. The day row the readers
   * report shows accumulates the day's count.
   */
  private async remindEachOnce(notice: NoticeEntity, date: string, context: RequestContext, now: Date): Promise<NoticeRemindResultDto> {
    const { read, notRead } = await this.report(notice, context);
    const pending = [...notRead, ...(notice.requiresAck ? read.filter((r) => !r.receipt.acknowledgedAt).map((r) => r.person) : [])];
    const r = await remindNotRecently({ dynamoDb: this.dynamoDb, systemMessages: this.systemMessages }, {
      tenantId: context.tenantId, userId: context.userId, kind: 'notice', refId: notice.noticeId, schoolId: notice.schoolId, date,
      source: 'notices.reminder', category: 'notice', title: notice.title, body: notice.requiresAck ? REMIND_ACK_BODY : REMIND_BODY, link: `/notices/${notice.noticeId}`,
      groups: [
        { tag: 'f', parties: pending.filter((p) => p.kind !== 'staff').map((p) => p.party), channels: ['in_app', 'push'] },
        { tag: 's', parties: pending.filter((p) => p.kind === 'staff').map((p) => p.party), channels: ['in_app'] },
      ],
    }, now);
    if (r.sent > 0) {
      const at = now.toISOString();
      await this.audit.commit(this.dynamoDb.getSystemClient(), context, [{
        Update: {
          TableName: this.dynamoDb.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.noticeRemind(notice.schoolId, notice.noticeId, date) },
          UpdateExpression: 'SET entityType = :t, noticeId = :n, schoolId = :s, #date = :d, sentAt = :at, updatedAt = :at, updatedBy = :u, '
            + 'createdAt = if_not_exists(createdAt, :at), createdBy = if_not_exists(createdBy, :u) ADD #count :c, #version :one',
          ExpressionAttributeNames: { '#date': 'date', '#count': 'count', '#version': 'version' },
          ExpressionAttributeValues: { ':t': 'NOTICE_REMIND', ':n': notice.noticeId, ':s': notice.schoolId, ':d': date, ':at': at, ':u': context.userId, ':c': r.sent, ':one': 1 },
        },
      }], [{ schoolId: notice.schoolId, action: 'NOTICE_REMINDED', target: { type: 'notice', id: notice.noticeId }, after: { date, sent: r.sent, skipped: r.skipped } }]);
      this.logger.log({ action: 'notices.reminded', noticeId: notice.noticeId, sent: r.sent, skipped: r.skipped });
    }
    return { status: r.status, date, count: r.sent, sent: r.sent, skipped: r.skipped };
  }

  private async authorize(schoolId: string, noticeId: string, context: RequestContext): Promise<NoticeEntity> {
    if (!(await academicFlagOn('acadNotices', context.tenantId)) || !(await academicFlagOn('acadNoticeReaders', context.tenantId))) {
      throw new NotFoundException({ code: 'NOTICE_READERS_DISABLED', message: 'Notice readers are not turned on for this school' });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    const family = scope.type === 'student' || role === 'Parent' || role === 'Student';
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const notice = await this.dynamoDb.getItem<NoticeEntity>(client, context.tenantId, EntityKeyBuilder.notice(schoolId, noticeId), true);
    if (!notice || notice.isActive === false || notice.entityType !== 'NOTICE') {
      throw new NotFoundException({ code: 'NOTICE_NOT_FOUND', message: 'No such notice at this school', meta: { noticeId } });
    }
    const manager = !family && !!role && MANAGER_ROLES.has(role) && await schoolLetsManageNotices(this.identity, schoolId, role, context);
    if (!manager && (family || !ownClassNotice(notice, scope, context.userId))) {
      throw new ForbiddenException({ code: 'NOTICE_READERS_STAFF_ONLY', message: 'Only school leaders, office staff and the class teacher see who read a notice' });
    }
    return notice;
  }

  /** The audience split into readers and non-readers, matched on each person's login. */
  private async report(notice: NoticeEntity, context: RequestContext) {
    const people: Person[] = notice.audience === 'staff' ? [] : await this.announcer.audience.families(notice, context);
    let partial = false;
    if (notice.audience !== 'families') {
      const staff = await this.staff(notice.schoolId, context);
      people.push(...staff.people);
      partial = staff.partial;
    }
    const client = this.dynamoDb.getSystemClient();
    const rows = await queryEveryPage<NoticeReadEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<NoticeReadEntity>(client, context.tenantId, EntityKeyBuilder.noticeReadPrefix(notice.schoolId, notice.noticeId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const receipts = new Map(rows.filter((r) => r.entityType === 'NOTICE_READ').map((r) => [r.userId, r]));
    const read: Array<{ person: Person; receipt: NoticeReadEntity }> = [];
    const notRead: Person[] = [];
    const inAudience = new Set<string>();
    for (const person of people) {
      inAudience.add(person.userId);
      const receipt = receipts.get(person.userId);
      if (receipt) read.push({ person, receipt });
      else notRead.push(person);
    }
    const otherReadCount = [...receipts.keys()].filter((userId) => !inAudience.has(userId)).length;
    return { read, notRead, otherReadCount, partial };
  }

  /** The school's active staff with a login. A staff list identity cannot give in full is marked partial, never an error. */
  private async staff(schoolId: string, context: RequestContext): Promise<{ people: Person[]; partial: boolean }> {
    const people: Person[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < STAFF_PAGES_MAX; page++) {
        const r = await this.identity.getSchoolStaff(schoolId, context, { employmentStatus: 'active', limit: STAFF_PAGE, ...(cursor && { cursor }) });
        for (const s of r.items ?? []) {
          const userId = s.userId;
          if (!userId) continue;
          const role = s.schoolAssignments?.find((a) => a.schoolId === schoolId)?.role ?? s.role;
          people.push({ party: `staff:${s.staffId}`, kind: 'staff', userId, name: [s.firstName, s.lastSurname].filter(Boolean).join(' '), ...(role && { role }) });
        }
        if (!r.hasMore || !r.lastEvaluatedKey) return { people, partial: false };
        cursor = r.lastEvaluatedKey;
      }
      return { people, partial: true };
    } catch (error) {
      this.logger.warn({ action: 'notices.readers_staff_unavailable', error: error instanceof Error ? error.message : 'unknown' });
      return { people, partial: true };
    }
  }
}

/** A teacher's own class notice: they wrote it, or it goes only to classrooms they teach. */
function ownClassNotice(n: NoticeEntity, scope: DataScope, userId: string): boolean {
  if (scope.type !== 'section') return false;
  if (n.createdBy === userId) return true;
  if (!n.sectionIds?.length || n.gradeLevels || n.tagIds || n.groupIds) return false;
  const mine = new Set(scope.sectionIds ?? []);
  return n.sectionIds.every((s) => mine.has(s));
}
