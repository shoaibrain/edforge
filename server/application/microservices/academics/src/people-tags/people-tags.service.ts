import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import {
  PEOPLE_TAG_MAX_PER_SCHOOL,
  type CreatePeopleTagDto,
  type PeopleTagListDto,
  type PeopleTagMemberListDto,
  type PeopleTagMembersResultDto,
  type PeopleTagResponseDto,
  type StudentTagListDto,
  type TaggedPersonType,
  type UpdatePeopleTagDto,
  type UpdatePeopleTagMembersDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { ContactEntity } from '../common/entities/contact.entity';
import { PeopleViewerService, viewerSees, viewerSeesPerson, type PeopleViewer } from './people-viewer';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export interface PeopleTagEntity extends BaseEntity {
  entityType: 'PEOPLE_TAG';
  tagId: string;
  schoolId: string;
  name: string;
  color?: string;
  category?: string;
  description?: string;
  sensitive: boolean;
  status: 'active' | 'archived';
  memberCount: number;
}

export interface PeopleTagAssignmentEntity extends BaseEntity {
  entityType: 'PEOPLE_TAG_ASSIGN';
  schoolId: string;
  tagId: string;
  personType: TaggedPersonType;
  personId: string;
  startDate?: string;
  endDate?: string;
  gsi1pk: string;
  gsi1sk: string;
}

/** One transaction holds this many assignment writes, the tag counter update and one audit row. */
const MEMBER_WRITES_PER_TRANSACTION = 90;
/** A school's staff list is read in pages of 200; 25 pages covers 5,000 staff. */
const STAFF_PAGES_MAX = 25;

export function tagMemberSortPrefix(tagId: string): string {
  return `TAG_ASSIGN#${tagId}#`;
}

/** An assignment holds on `asOf` when the day is inside its optional dates. */
export function assignmentHolds(a: Pick<PeopleTagAssignmentEntity, 'startDate' | 'endDate'>, asOf: string): boolean {
  return (!a.startDate || a.startDate <= asOf) && (!a.endDate || a.endDate >= asOf);
}

function nameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export function tagToDto(e: PeopleTagEntity): PeopleTagResponseDto {
  return {
    tagId: e.tagId,
    schoolId: e.schoolId,
    name: e.name,
    ...(e.color && { color: e.color }),
    ...(e.category && { category: e.category }),
    ...(e.description && { description: e.description }),
    sensitive: e.sensitive,
    status: e.status,
    memberCount: Math.max(0, e.memberCount ?? 0),
    createdAt: e.createdAt,
    createdBy: e.createdBy,
    updatedAt: e.updatedAt,
    version: e.version,
  };
}

function cancelled(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException';
}

/**
 * #1948 — a school's tags and who holds them. Tag rows sit on the base table
 * (`TAG#{schoolId}#{tagId}`); each hold is its own row, listed per person by
 * the base-table prefix and per tag on GSI1 (`TAG_ASSIGN#{tagId}#{personId}`).
 * Every write commits with its audit row.
 */
@Injectable()
export class PeopleTagsService {
  private readonly logger = new Logger(PeopleTagsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly viewers: PeopleViewerService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }

  async allTags(client: DynamoDBDocumentClient, schoolId: string, tenantId: string): Promise<PeopleTagEntity[]> {
    return queryEveryPage<PeopleTagEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<PeopleTagEntity>(client, tenantId, `TAG#${schoolId}#`, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  async tagHolders(client: DynamoDBDocumentClient, schoolId: string, tenantId: string, tagId: string): Promise<PeopleTagAssignmentEntity[]> {
    return queryEveryPage<PeopleTagAssignmentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<PeopleTagAssignmentEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), tagMemberSortPrefix(tagId), 'begins_with',
        undefined, undefined, undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  /** The tag, or 404 when it is missing or hidden from this viewer (a hidden tag is not confirmed to exist). */
  async visibleTag(client: DynamoDBDocumentClient, schoolId: string, tagId: string, context: RequestContext, viewer: PeopleViewer): Promise<PeopleTagEntity> {
    const tag = await this.dynamoDBClient.getItem<PeopleTagEntity>(client, context.tenantId, EntityKeyBuilder.peopleTag(schoolId, tagId));
    if (!tag || (tag.sensitive && !viewer.seesSensitive)) {
      throw new NotFoundException({ code: 'PEOPLE_TAG_NOT_FOUND', message: 'Tag not found', meta: { schoolId, tagId } });
    }
    return tag;
  }

  async listTags(schoolId: string, opts: { includeArchived?: boolean }, context: RequestContext): Promise<PeopleTagListDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const items = (await this.allTags(client, schoolId, context.tenantId))
      .filter((t) => viewer.seesSensitive || !t.sensitive)
      .filter((t) => opts.includeArchived || t.status !== 'archived')
      .sort((a, b) => (a.category ?? '').localeCompare(b.category ?? '') || a.name.localeCompare(b.name))
      .map(tagToDto);
    return { items, total: items.length };
  }

  async createTag(schoolId: string, dto: CreatePeopleTagDto, context: RequestContext): Promise<PeopleTagResponseDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'manage');
    if (dto.sensitive && !viewer.seesSensitive) {
      throw new BadRequestException({ code: 'PEOPLE_TAG_SENSITIVE_FORBIDDEN', message: 'Only school leaders and counselors can create a sensitive tag', meta: { schoolId } });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.allTags(client, schoolId, context.tenantId);
    if (existing.length >= PEOPLE_TAG_MAX_PER_SCHOOL) {
      throw new BadRequestException({ code: 'PEOPLE_TAG_LIMIT', message: `A school can have at most ${PEOPLE_TAG_MAX_PER_SCHOOL} tags; archive or reuse one`, meta: { schoolId, limit: PEOPLE_TAG_MAX_PER_SCHOOL } });
    }
    this.assertNameFree(existing, dto.name, schoolId);
    await this.claimExistingNames(client, schoolId, existing, context);
    const now = new Date().toISOString();
    const tagId = randomUUID();
    const entity: PeopleTagEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.peopleTag(schoolId, tagId),
      entityType: 'PEOPLE_TAG',
      tagId,
      schoolId,
      name: dto.name.trim(),
      ...(dto.color && { color: dto.color }),
      ...(dto.category && { category: dto.category }),
      ...(dto.description && { description: dto.description }),
      sensitive: dto.sensitive ?? false,
      status: 'active',
      memberCount: 0,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        this.nameClaim(context, schoolId, entity.name, tagId, now),
      ], [{ schoolId, action: 'people_tag.create', target: { type: 'PEOPLE_TAG', id: tagId }, after: { name: entity.name, sensitive: entity.sensitive, category: entity.category } }]);
    } catch (err) {
      if (cancelled(err)) throw this.nameTaken(schoolId, entity.name);
      throw err;
    }
    this.logger.log(`tag created: schoolId=${schoolId} tagId=${tagId} by=${context.userId}`);
    return tagToDto(entity);
  }

  async updateTag(schoolId: string, tagId: string, dto: UpdatePeopleTagDto, context: RequestContext): Promise<PeopleTagResponseDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'manage');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const tag = await this.visibleTag(client, schoolId, tagId, context, viewer);
    if (dto.expectedVersion !== undefined && dto.expectedVersion !== tag.version) {
      throw new ConflictException({ code: 'PEOPLE_TAG_VERSION_CONFLICT', message: 'The tag was changed by someone else; refresh and retry', meta: { tagId, version: tag.version } });
    }
    if (dto.sensitive !== undefined && dto.sensitive !== tag.sensitive && !viewer.seesSensitive) {
      throw new BadRequestException({ code: 'PEOPLE_TAG_SENSITIVE_FORBIDDEN', message: 'Only school leaders and counselors can change whether a tag is sensitive', meta: { tagId } });
    }
    const renamed = dto.name !== undefined && dto.name !== null && nameKey(dto.name) !== nameKey(tag.name);
    if (renamed) {
      const others = (await this.allTags(client, schoolId, context.tenantId)).filter((t) => t.tagId !== tagId);
      this.assertNameFree(others, dto.name!, schoolId);
      await this.claimExistingNames(client, schoolId, others, context);
    }

    const sets: string[] = ['updatedAt = :now', 'updatedBy = :by', 'version = version + :one'];
    const removes: string[] = [];
    const values: Record<string, unknown> = { ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':v': tag.version };
    const names: Record<string, string> = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const fields: Array<keyof UpdatePeopleTagDto & keyof PeopleTagEntity> = ['name', 'color', 'category', 'description', 'sensitive', 'status'];
    for (const field of fields) {
      const value = dto[field];
      if (value === undefined || value === tag[field] || (value === null && tag[field] === undefined)) continue;
      names[`#${field}`] = field;
      before[field] = tag[field] ?? null;
      after[field] = value;
      if (value === null) removes.push(`#${field}`);
      else {
        sets.push(`#${field} = :${field}`);
        values[`:${field}`] = field === 'name' ? (value as string).trim() : value;
      }
    }
    if (Object.keys(after).length === 0) return tagToDto(tag);

    const update = `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`;
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: tag.entityKey },
          UpdateExpression: update,
          ExpressionAttributeValues: values,
          ExpressionAttributeNames: { ...names, '#version': 'version' },
          ConditionExpression: '#version = :v',
        },
      },
      // A tag made before name claims existed has no old claim row; deleting a missing row is a no-op.
      ...(renamed ? [
        { Delete: { TableName: this.dynamoDBClient.getTableName(), Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.peopleTagName(schoolId, nameKey(tag.name)) } } },
        this.nameClaim(context, schoolId, dto.name!, tagId, values[':now'] as string),
      ] : [])], [{ schoolId, action: 'people_tag.update', target: { type: 'PEOPLE_TAG', id: tagId }, before, after }]);
    } catch (err) {
      if (cancelled(err)) {
        if (renamed) {
          const claim = await this.dynamoDBClient.getItem<{ tagId: string }>(client, context.tenantId, EntityKeyBuilder.peopleTagName(schoolId, nameKey(dto.name!)), true);
          if (claim && claim.tagId !== tagId) throw this.nameTaken(schoolId, dto.name!);
        }
        throw new ConflictException({ code: 'PEOPLE_TAG_VERSION_CONFLICT', message: 'The tag was changed by someone else; refresh and retry', meta: { tagId } });
      }
      throw err;
    }
    const written = await this.dynamoDBClient.getItem<PeopleTagEntity>(client, context.tenantId, tag.entityKey, true);
    return tagToDto(written ?? tag);
  }

  async listTagMembers(schoolId: string, tagId: string, context: RequestContext): Promise<PeopleTagMemberListDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.visibleTag(client, schoolId, tagId, context, viewer);
    const items = (await this.tagHolders(client, schoolId, context.tenantId, tagId))
      .filter((a) => viewerSeesPerson(viewer, a.personType, a.personId))
      .map((a) => ({
        personType: a.personType,
        personId: a.personId,
        ...(a.startDate && { startDate: a.startDate }),
        ...(a.endDate && { endDate: a.endDate }),
        assignedAt: a.createdAt,
        assignedBy: a.createdBy,
      }));
    return { items, total: items.length };
  }

  /** Students holding any of `tagIds` on `asOf` (the school's today by default) that the caller may see; for list filters. */
  async tagStudentIds(schoolId: string, tagIds: string[], context: RequestContext, asOf?: string): Promise<Set<string>> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const day = asOf ?? (await this.schoolToday(context));
    const ids = new Set<string>();
    for (const tagId of tagIds) {
      await this.visibleTag(client, schoolId, tagId, context, viewer);
      for (const a of await this.tagHolders(client, schoolId, context.tenantId, tagId)) {
        if (a.personType === 'student' && assignmentHolds(a, day) && viewerSees(viewer, a.personId)) ids.add(a.personId);
      }
    }
    return ids;
  }

  async updateTagMembers(schoolId: string, tagId: string, dto: UpdatePeopleTagMembersDto, context: RequestContext): Promise<PeopleTagMembersResultDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'manage');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const tag = await this.visibleTag(client, schoolId, tagId, context, viewer);
    const personType = dto.personType ?? 'student';
    const add = [...new Set(dto.add ?? [])];
    const remove = [...new Set(dto.remove ?? [])];
    const both = add.filter((id) => remove.includes(id));
    if (both.length) {
      throw new BadRequestException({ code: 'PEOPLE_TAG_ADD_AND_REMOVE', message: 'A person cannot be added and removed in the same call', meta: { personIds: both } });
    }
    if (add.length && tag.status === 'archived') {
      throw new ConflictException({ code: 'PEOPLE_TAG_ARCHIVED', message: 'This tag is archived; restore it before adding people', meta: { tagId } });
    }

    const holders = new Set((await this.tagHolders(client, schoolId, context.tenantId, tagId)).filter((a) => a.personType === personType).map((a) => a.personId));
    const atSchool = await this.peopleAtSchool(client, schoolId, personType, add, context);
    const notFound = add.filter((id) => !atSchool.has(id) || !viewerSeesPerson(viewer, personType, id));
    const valid = add.filter((id) => !notFound.includes(id));
    const toAdd = valid.filter((id) => !holders.has(id));
    const outOfScope = remove.filter((id) => !viewerSeesPerson(viewer, personType, id));
    const toRemove = remove.filter((id) => holders.has(id) && !outOfScope.includes(id));
    const result: PeopleTagMembersResultDto = {
      dryRun: !!dto.dryRun,
      added: toAdd.length,
      removed: toRemove.length,
      unchanged: valid.length - toAdd.length,
      notTagged: remove.length - toRemove.length,
      notFound,
    };
    if (dto.dryRun || (toAdd.length === 0 && toRemove.length === 0)) return result;

    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const ops: Array<{ kind: 'add' | 'remove'; personId: string }> = [
      ...toAdd.map((personId) => ({ kind: 'add' as const, personId })),
      ...toRemove.map((personId) => ({ kind: 'remove' as const, personId })),
    ];
    for (let i = 0; i < ops.length; i += MEMBER_WRITES_PER_TRANSACTION) {
      const chunk = ops.slice(i, i + MEMBER_WRITES_PER_TRANSACTION);
      const items: TransactItem[] = chunk.map(({ kind, personId }) => {
        const entityKey = EntityKeyBuilder.peopleTagAssignment(schoolId, personType, personId, tagId);
        if (kind === 'remove') {
          return { Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey }, ConditionExpression: 'attribute_exists(entityKey)' } };
        }
        const row: PeopleTagAssignmentEntity = {
          tenantId: context.tenantId,
          entityKey,
          entityType: 'PEOPLE_TAG_ASSIGN',
          schoolId,
          tagId,
          personType,
          personId,
          ...(dto.startDate && { startDate: dto.startDate }),
          ...(dto.endDate && { endDate: dto.endDate }),
          gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
          gsi1sk: `${tagMemberSortPrefix(tagId)}${personId}`,
          createdAt: now,
          createdBy: context.userId,
          updatedAt: now,
          updatedBy: context.userId,
          version: 1,
        };
        return { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } };
      });
      const delta = chunk.reduce((n, op) => n + (op.kind === 'add' ? 1 : -1), 0);
      items.push({
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: tag.entityKey },
          UpdateExpression: 'ADD memberCount :delta SET updatedAt = :now, updatedBy = :by',
          ExpressionAttributeValues: { ':delta': delta, ':now': now, ':by': context.userId },
          ConditionExpression: 'attribute_exists(entityKey)',
        },
      });
      const added = chunk.filter((op) => op.kind === 'add').map((op) => op.personId);
      const removed = chunk.filter((op) => op.kind === 'remove').map((op) => op.personId);
      try {
        await this.audit.commit(client, context, items, [{
          schoolId,
          action: 'people_tag.members',
          target: { type: 'PEOPLE_TAG', id: tagId },
          after: { personType, ...(added.length && { added }), ...(removed.length && { removed }), ...(dto.startDate && { startDate: dto.startDate }), ...(dto.endDate && { endDate: dto.endDate }) },
        }]);
      } catch (err) {
        if (!cancelled(err)) throw err;
        throw new ConflictException({
          code: 'PEOPLE_TAG_MEMBERS_CHANGED',
          message: 'Someone else changed who holds this tag at the same time; nothing in this batch was written. Retry: people already done are skipped.',
          meta: { tagId, written: i },
        });
      }
    }
    this.logger.log(`tag members: schoolId=${schoolId} tagId=${tagId} added=${toAdd.length} removed=${toRemove.length} by=${context.userId}`);
    return result;
  }

  async studentTags(schoolId: string, studentId: string, context: RequestContext): Promise<StudentTagListDto> {
    return this.personTags(schoolId, 'student', studentId, context);
  }

  /** A person's current tags. A guardian or staff member is visible only to callers who see the whole school. */
  async personTags(schoolId: string, personType: TaggedPersonType, personId: string, context: RequestContext): Promise<StudentTagListDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let visible = viewerSeesPerson(viewer, personType, personId);
    if (visible && personType === 'student') {
      const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
      visible = await this.dataScope.checkStudentInScope(scope, personId, context);
    } else if (visible) {
      visible = (await this.peopleAtSchool(client, schoolId, personType, [personId], context)).has(personId);
    }
    if (!visible) {
      throw new NotFoundException({ code: 'PERSON_NOT_FOUND', message: 'Person not found', meta: { personType, personId } });
    }
    const prefix = `TAG_ASSIGN#${schoolId}#${personType}#${personId}#`;
    const holds = await queryEveryPage<PeopleTagAssignmentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<PeopleTagAssignmentEntity>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const today = await this.schoolToday(context);
    const current = holds.filter((h) => assignmentHolds(h, today));
    const tags = await this.dynamoDBClient.batchGetItems<PeopleTagEntity>(
      client,
      current.map((h) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.peopleTag(schoolId, h.tagId) })),
    );
    const byId = new Map(tags.filter((t) => t.status !== 'archived' && (viewer.seesSensitive || !t.sensitive)).map((t) => [t.tagId, t]));
    const items = current
      .filter((h) => byId.has(h.tagId))
      .map((h) => {
        const t = byId.get(h.tagId)!;
        return {
          tagId: t.tagId,
          name: t.name,
          ...(t.color && { color: t.color }),
          ...(t.category && { category: t.category }),
          sensitive: t.sensitive,
          ...(h.startDate && { startDate: h.startDate }),
          ...(h.endDate && { endDate: h.endDate }),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { items };
  }

  /**
   * The ids that name a live person of this kind at the school: a student
   * whose primary school it is, an active guardian Contact of the tenant, or a
   * staff member identity lists at the school.
   */
  async peopleAtSchool(client: DynamoDBDocumentClient, schoolId: string, personType: TaggedPersonType, ids: string[], context: RequestContext): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    if (personType === 'student') return this.studentsAtSchool(client, schoolId, ids, context.tenantId);
    if (personType === 'guardian') {
      const found = await this.dynamoDBClient.batchGetItems<ContactEntity>(client, ids.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.contact(id) })));
      return new Set(found.filter((c) => c.entityType === 'CONTACT' && c.isActive !== false).map((c) => c.contactId));
    }
    const wanted = new Set(ids);
    const atSchool = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < STAFF_PAGES_MAX; page++) {
      const r = await this.identityClient.getSchoolStaff(schoolId, context, { limit: 200, ...(cursor && { cursor }) });
      for (const s of r.items ?? []) if (wanted.has(s.staffId)) atSchool.add(s.staffId);
      if (!r.hasMore || !r.lastEvaluatedKey || atSchool.size === wanted.size) break;
      cursor = r.lastEvaluatedKey;
    }
    return atSchool;
  }

  /** The ids among `studentIds` that are live students of this school (not merged away, and not deleted: `deleteStudent` sets status `inactive`). */
  async studentsAtSchool(client: DynamoDBDocumentClient, schoolId: string, studentIds: string[], tenantId: string): Promise<Set<string>> {
    if (studentIds.length === 0) return new Set();
    const found = await this.dynamoDBClient.batchGetItems<Student>(client, studentIds.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.student(id) })));
    return new Set(found.filter((s) => s.primarySchoolId === schoolId && !s.mergedIntoStudentId && s.status !== 'inactive').map((s) => s.studentId));
  }

  /**
   * Tags made before name claims existed have no claim row, so a create could
   * race one of their names. Before a create or rename, every listed tag's
   * claim is read and any missing one is written (conditioned, so a claim
   * another request writes first wins and its own failure is ignored). After
   * that the new claim's condition covers every existing name.
   */
  private async claimExistingNames(client: DynamoDBDocumentClient, schoolId: string, tags: PeopleTagEntity[], context: RequestContext): Promise<void> {
    if (tags.length === 0) return;
    const byKey = new Map(tags.map((t) => [EntityKeyBuilder.peopleTagName(schoolId, nameKey(t.name)), t]));
    const found = await this.dynamoDBClient.batchGetItems<{ entityKey: string }>(client, [...byKey.keys()].map((entityKey) => ({ tenantId: context.tenantId, entityKey })));
    const have = new Set(found.map((c) => c.entityKey));
    const now = new Date().toISOString();
    for (const [entityKey, t] of byKey) {
      if (have.has(entityKey)) continue;
      try {
        await this.dynamoDBClient.putItem(client, { tenantId: context.tenantId, entityKey, entityType: 'PEOPLE_TAG_NAME', schoolId, tagId: t.tagId, createdAt: now, createdBy: context.userId }, 'attribute_not_exists(entityKey)');
        this.logger.log(`tag name claim backfilled: schoolId=${schoolId} tagId=${t.tagId}`);
      } catch (err) {
        if (!cancelled(err)) throw err;
      }
    }
  }

  /** The name claim row, written in the same transaction as the tag; a taken name cancels it. */
  private nameClaim(context: RequestContext, schoolId: string, name: string, tagId: string, now: string) {
    return {
      Put: {
        TableName: this.dynamoDBClient.getTableName(),
        Item: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.peopleTagName(schoolId, nameKey(name)), entityType: 'PEOPLE_TAG_NAME', schoolId, tagId, createdAt: now, createdBy: context.userId },
        ConditionExpression: 'attribute_not_exists(entityKey)',
      },
    };
  }

  private nameTaken(schoolId: string, name: string): ConflictException {
    return new ConflictException({ code: 'PEOPLE_TAG_NAME_TAKEN', message: `This school already has a tag named "${name.trim()}"`, meta: { schoolId } });
  }

  private assertNameFree(tags: PeopleTagEntity[], name: string, schoolId: string): void {
    const key = nameKey(name);
    const clash = tags.find((t) => nameKey(t.name) === key);
    if (clash) {
      throw new ConflictException({ code: 'PEOPLE_TAG_NAME_TAKEN', message: `This school already has a tag named "${clash.name}"`, meta: { schoolId, tagId: clash.tagId } });
    }
  }
}
