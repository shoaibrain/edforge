import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import {
  PEOPLE_GROUP_MAX_PER_SCHOOL,
  PEOPLE_GROUP_PREVIEW_SAMPLE,
  type CreatePeopleGroupDto,
  type PeopleGroupListDto,
  type PeopleGroupMembersDto,
  type PeopleGroupResponseDto,
  type PeopleGroupRule,
  type PreviewPeopleGroupDto,
  type UpdatePeopleGroupDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { PeopleViewerService, viewerSees, type PeopleViewer } from './people-viewer';
import { PeopleTagsService, assignmentHolds, type PeopleTagEntity } from './people-tags.service';

export interface PeopleGroupEntity extends BaseEntity {
  entityType: 'PEOPLE_GROUP';
  groupId: string;
  schoolId: string;
  name: string;
  description?: string;
  kind: 'static' | 'rule';
  memberIds?: string[];
  rule?: PeopleGroupRule;
  isActive: boolean;
}

type GroupShape = Pick<PeopleGroupEntity, 'kind' | 'memberIds' | 'rule'>;

function groupToDto(e: PeopleGroupEntity, viewer: PeopleViewer): PeopleGroupResponseDto {
  return {
    groupId: e.groupId,
    schoolId: e.schoolId,
    name: e.name,
    ...(e.description && { description: e.description }),
    kind: e.kind,
    ...(e.kind === 'static' && { memberIds: (e.memberIds ?? []).filter((id) => viewerSees(viewer, id)) }),
    ...(e.kind === 'rule' && e.rule && { rule: e.rule }),
    createdAt: e.createdAt,
    createdBy: e.createdBy,
    updatedAt: e.updatedAt,
    version: e.version,
  };
}

export function ruleTagIds(rule: PeopleGroupRule | undefined): string[] {
  if (!rule) return [];
  return [...new Set([...(rule.tagsAll ?? []), ...(rule.tagsAny ?? []), ...(rule.tagsNone ?? [])])];
}

/**
 * Pure rule check for one student. `holders` maps a tag id to the students
 * who hold it on the day; `sectionMembers` is everyone on the rule's
 * classrooms' active rosters.
 */
export function studentMatchesRule(
  s: Pick<Student, 'studentId' | 'status' | 'currentGradeLevel' | 'residency' | 'transportRouteId'>,
  rule: PeopleGroupRule,
  holders: ReadonlyMap<string, ReadonlySet<string>>,
  sectionMembers?: ReadonlySet<string>,
): boolean {
  const statuses = rule.statuses ?? ['active'];
  if (!statuses.includes(s.status)) return false;
  if (rule.gradeLevels && !rule.gradeLevels.includes(s.currentGradeLevel)) return false;
  if (rule.residency && (s.residency ?? 'day_scholar') !== rule.residency) return false;
  if (rule.transportRouteIds && !(s.transportRouteId && rule.transportRouteIds.includes(s.transportRouteId))) return false;
  if (rule.sectionIds && !sectionMembers?.has(s.studentId)) return false;
  const holds = (tagId: string) => holders.get(tagId)?.has(s.studentId) ?? false;
  if (rule.tagsAll && !rule.tagsAll.every(holds)) return false;
  if (rule.tagsAny && !rule.tagsAny.some(holds)) return false;
  if (rule.tagsNone && rule.tagsNone.some(holds)) return false;
  return true;
}

/**
 * #1948 — saved groups and the one resolver every consumer (messages, fees,
 * attendance lists, reports) uses. A rule group is evaluated on every read,
 * never stored as a member list, so it cannot go stale. The resolver only
 * returns students the caller may see, and a group built on a sensitive tag is
 * hidden from roles that cannot see that tag.
 */
@Injectable()
export class PeopleGroupsService {
  private readonly logger = new Logger(PeopleGroupsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly viewers: PeopleViewerService,
    private readonly tags: PeopleTagsService,
  ) {}

  async listGroups(schoolId: string, context: RequestContext): Promise<PeopleGroupListDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const hidden = await this.hiddenTagIds(client, schoolId, context.tenantId, viewer);
    const items = (await this.allGroups(client, schoolId, context.tenantId))
      .filter((g) => g.isActive && !ruleTagIds(g.rule).some((id) => hidden.has(id)))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((g) => groupToDto(g, viewer));
    return { items, total: items.length };
  }

  async getGroup(schoolId: string, groupId: string, context: RequestContext): Promise<PeopleGroupResponseDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return groupToDto(await this.visibleGroup(client, schoolId, groupId, context, viewer), viewer);
  }

  async createGroup(schoolId: string, dto: CreatePeopleGroupDto, context: RequestContext): Promise<PeopleGroupResponseDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'manage');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const active = (await this.allGroups(client, schoolId, context.tenantId)).filter((g) => g.isActive);
    if (active.length >= PEOPLE_GROUP_MAX_PER_SCHOOL) {
      throw new BadRequestException({ code: 'PEOPLE_GROUP_LIMIT', message: `A school can have at most ${PEOPLE_GROUP_MAX_PER_SCHOOL} groups; delete one first`, meta: { schoolId, limit: PEOPLE_GROUP_MAX_PER_SCHOOL } });
    }
    const shape: GroupShape = dto.kind === 'static'
      ? { kind: 'static', memberIds: [...new Set(dto.memberIds ?? [])] }
      : { kind: 'rule', rule: dto.rule };
    await this.assertShapeValid(client, schoolId, shape, context, viewer);

    const now = new Date().toISOString();
    const groupId = randomUUID();
    const entity: PeopleGroupEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.peopleGroup(schoolId, groupId),
      entityType: 'PEOPLE_GROUP',
      groupId,
      schoolId,
      name: dto.name.trim(),
      ...(dto.description && { description: dto.description }),
      ...shape,
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    await this.audit.commit(client, context, [
      { Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } },
    ], [{ schoolId, action: 'people_group.create', target: { type: 'PEOPLE_GROUP', id: groupId }, after: { name: entity.name, kind: entity.kind, ...(shape.rule && { rule: shape.rule }), ...(shape.memberIds && { memberCount: shape.memberIds.length }) } }]);
    this.logger.log(`group created: schoolId=${schoolId} groupId=${groupId} kind=${entity.kind} by=${context.userId}`);
    return groupToDto(entity, viewer);
  }

  async updateGroup(schoolId: string, groupId: string, dto: UpdatePeopleGroupDto, context: RequestContext): Promise<PeopleGroupResponseDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'manage');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const group = await this.visibleGroup(client, schoolId, groupId, context, viewer);
    if (dto.expectedVersion !== undefined && dto.expectedVersion !== group.version) {
      throw new ConflictException({ code: 'PEOPLE_GROUP_VERSION_CONFLICT', message: 'The group was changed by someone else; refresh and retry', meta: { groupId, version: group.version } });
    }
    if (dto.memberIds && group.kind !== 'static') {
      throw new BadRequestException({ code: 'PEOPLE_GROUP_KIND_MISMATCH', message: 'memberIds can only be set on a static group', meta: { groupId, kind: group.kind } });
    }
    if (dto.rule && group.kind !== 'rule') {
      throw new BadRequestException({ code: 'PEOPLE_GROUP_KIND_MISMATCH', message: 'rule can only be set on a rule group', meta: { groupId, kind: group.kind } });
    }
    const memberIds = dto.memberIds ? [...new Set(dto.memberIds)] : undefined;
    if (memberIds || dto.rule) await this.assertShapeValid(client, schoolId, { kind: group.kind, memberIds, rule: dto.rule }, context, viewer);

    const sets = ['updatedAt = :now', 'updatedBy = :by', 'version = version + :one'];
    const removes: string[] = [];
    const values: Record<string, unknown> = { ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':v': group.version, ':true': true };
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (dto.name !== undefined && dto.name.trim() !== group.name) {
      sets.push('#name = :name'); values[':name'] = dto.name.trim(); before.name = group.name; after.name = dto.name.trim();
    }
    if (dto.description !== undefined && (dto.description ?? undefined) !== group.description) {
      if (dto.description === null) removes.push('description');
      else { sets.push('description = :description'); values[':description'] = dto.description; }
      before.description = group.description ?? null; after.description = dto.description;
    }
    if (memberIds) {
      sets.push('memberIds = :memberIds'); values[':memberIds'] = memberIds;
      const old = new Set(group.memberIds ?? []);
      const now = new Set(memberIds);
      after.added = memberIds.filter((id) => !old.has(id));
      after.removed = [...old].filter((id) => !now.has(id));
    }
    if (dto.rule) {
      sets.push('#rule = :rule'); values[':rule'] = dto.rule; before.rule = group.rule; after.rule = dto.rule;
    }
    if (Object.keys(after).length === 0) return groupToDto(group, viewer);

    await this.commitUpdate(client, context, group, `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`, values, {
      schoolId, action: 'people_group.update', target: { type: 'PEOPLE_GROUP', id: groupId }, before, after,
    });
    const written = await this.dynamoDBClient.getItem<PeopleGroupEntity>(client, context.tenantId, group.entityKey, true);
    return groupToDto(written ?? group, viewer);
  }

  /** Soft delete (`isActive = false`); the row and its audit trail stay. */
  async deleteGroup(schoolId: string, groupId: string, context: RequestContext): Promise<void> {
    const viewer = await this.viewers.viewer(schoolId, context, 'manage');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const group = await this.visibleGroup(client, schoolId, groupId, context, viewer);
    await this.commitUpdate(client, context, group, 'SET isActive = :false, updatedAt = :now, updatedBy = :by, version = version + :one', {
      ':false': false, ':true': true, ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':v': group.version,
    }, { schoolId, action: 'people_group.delete', target: { type: 'PEOPLE_GROUP', id: groupId }, before: { name: group.name, kind: group.kind } });
    this.logger.log(`group deleted: schoolId=${schoolId} groupId=${groupId} by=${context.userId}`);
  }

  async groupMembers(schoolId: string, groupId: string, opts: { asOf?: string }, context: RequestContext): Promise<PeopleGroupMembersDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const group = await this.visibleGroup(client, schoolId, groupId, context, viewer);
    const asOf = opts.asOf ?? (await this.tags.schoolToday(context));
    const students = await this.resolveStudents(client, schoolId, group, asOf, context, viewer);
    return { asOf, total: students.length, items: students.map(toMember) };
  }

  async previewRule(schoolId: string, dto: PreviewPeopleGroupDto, context: RequestContext): Promise<PeopleGroupMembersDto> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.assertRuleTagsVisible(client, schoolId, dto.rule, context, viewer);
    const asOf = dto.asOf ?? (await this.tags.schoolToday(context));
    const students = await this.resolveStudents(client, schoolId, { kind: 'rule', rule: dto.rule }, asOf, context, viewer);
    return { asOf, total: students.length, items: students.slice(0, PEOPLE_GROUP_PREVIEW_SAMPLE).map(toMember) };
  }

  /**
   * The resolver consumers call: the student ids in a group on `asOf` (the
   * school's today by default) that the caller may see.
   */
  async resolveGroupStudentIds(schoolId: string, groupId: string, context: RequestContext, asOf?: string): Promise<string[]> {
    const viewer = await this.viewers.viewer(schoolId, context, 'read');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const group = await this.visibleGroup(client, schoolId, groupId, context, viewer);
    const day = asOf ?? (await this.tags.schoolToday(context));
    return (await this.resolveStudents(client, schoolId, group, day, context, viewer)).map((s) => s.studentId);
  }

  private async resolveStudents(
    client: DynamoDBDocumentClient,
    schoolId: string,
    group: GroupShape,
    asOf: string,
    context: RequestContext,
    viewer: PeopleViewer,
  ): Promise<Student[]> {
    const students = (await this.schoolStudents(client, schoolId, context.tenantId))
      .filter((s) => !s.mergedIntoStudentId && viewerSees(viewer, s.studentId));
    let members: Student[];
    if (group.kind === 'static') {
      const picked = new Set(group.memberIds ?? []);
      members = students.filter((s) => picked.has(s.studentId));
    } else {
      const rule = group.rule!;
      const holders = new Map<string, Set<string>>();
      for (const tagId of ruleTagIds(rule)) {
        const rows = await this.tags.tagHolders(client, schoolId, context.tenantId, tagId);
        holders.set(tagId, new Set(rows.filter((a) => a.personType === 'student' && assignmentHolds(a, asOf)).map((a) => a.personId)));
      }
      const sectionMembers = rule.sectionIds ? await this.sectionMembers(client, schoolId, rule.sectionIds, context.tenantId) : undefined;
      members = students.filter((s) => studentMatchesRule(s, rule, holders, sectionMembers));
    }
    return members.sort((a, b) => (a.lastName ?? '').localeCompare(b.lastName ?? '') || (a.firstName ?? '').localeCompare(b.firstName ?? ''));
  }

  private async schoolStudents(client: DynamoDBDocumentClient, schoolId: string, tenantId: string): Promise<Student[]> {
    return queryEveryPage<Student>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), 'STUDENT#', 'begins_with',
        undefined, undefined, undefined, pageSize, true, startKey,
      );
      return { items: r.items.filter((s) => s.entityType === 'STUDENT'), lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  private async sectionMembers(client: DynamoDBDocumentClient, schoolId: string, sectionIds: string[], tenantId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const sectionId of sectionIds) {
      const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
        const r = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
          undefined, undefined, undefined, pageSize, true, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      });
      for (const row of rows) if (row.isActive && !row.endDate) ids.add(row.studentId);
    }
    return ids;
  }

  private async allGroups(client: DynamoDBDocumentClient, schoolId: string, tenantId: string): Promise<PeopleGroupEntity[]> {
    return queryEveryPage<PeopleGroupEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<PeopleGroupEntity>(client, tenantId, `GROUP#${schoolId}#`, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  private async hiddenTagIds(client: DynamoDBDocumentClient, schoolId: string, tenantId: string, viewer: PeopleViewer): Promise<Set<string>> {
    if (viewer.seesSensitive) return new Set();
    return new Set((await this.tags.allTags(client, schoolId, tenantId)).filter((t) => t.sensitive).map((t) => t.tagId));
  }

  /** The live group, or 404 when it is missing, deleted, or built on a tag the viewer cannot see. */
  private async visibleGroup(client: DynamoDBDocumentClient, schoolId: string, groupId: string, context: RequestContext, viewer: PeopleViewer): Promise<PeopleGroupEntity> {
    const group = await this.dynamoDBClient.getItem<PeopleGroupEntity>(client, context.tenantId, EntityKeyBuilder.peopleGroup(schoolId, groupId));
    const tagIds = ruleTagIds(group?.rule);
    const hidden = group && tagIds.length ? await this.hiddenTagIds(client, schoolId, context.tenantId, viewer) : new Set<string>();
    if (!group || !group.isActive || tagIds.some((id) => hidden.has(id))) {
      throw new NotFoundException({ code: 'PEOPLE_GROUP_NOT_FOUND', message: 'Group not found', meta: { schoolId, groupId } });
    }
    return group;
  }

  private async assertShapeValid(client: DynamoDBDocumentClient, schoolId: string, shape: GroupShape, context: RequestContext, viewer: PeopleViewer): Promise<void> {
    if (shape.kind === 'rule' && shape.rule) await this.assertRuleTagsVisible(client, schoolId, shape.rule, context, viewer);
    if (shape.kind === 'static' && shape.memberIds) {
      const atSchool = await this.tags.studentsAtSchool(client, schoolId, shape.memberIds, context.tenantId);
      const missing = shape.memberIds.filter((id) => !atSchool.has(id) || !viewerSees(viewer, id));
      if (missing.length) {
        throw new BadRequestException({ code: 'PEOPLE_GROUP_MEMBER_NOT_FOUND', message: 'Every member must be a student of this school', meta: { studentIds: missing } });
      }
    }
  }

  private async assertRuleTagsVisible(client: DynamoDBDocumentClient, schoolId: string, rule: PeopleGroupRule, context: RequestContext, viewer: PeopleViewer): Promise<void> {
    const ids = ruleTagIds(rule);
    if (!ids.length) return;
    const known = new Map((await this.tags.allTags(client, schoolId, context.tenantId)).map((t): [string, PeopleTagEntity] => [t.tagId, t]));
    const missing = ids.filter((id) => !known.has(id) || (known.get(id)!.sensitive && !viewer.seesSensitive));
    if (missing.length) {
      throw new BadRequestException({ code: 'PEOPLE_TAG_NOT_FOUND', message: 'The rule names a tag this school does not have', meta: { tagIds: missing } });
    }
  }

  private async commitUpdate(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    group: PeopleGroupEntity,
    update: string,
    values: Record<string, unknown>,
    event: Parameters<AcademicAuditService['commit']>[3][number],
  ): Promise<void> {
    const names: Record<string, string> = { '#version': 'version', '#isActive': 'isActive' };
    if (update.includes('#name')) names['#name'] = 'name';
    if (update.includes('#rule')) names['#rule'] = 'rule';
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: group.entityKey },
          UpdateExpression: update,
          ExpressionAttributeValues: values,
          ExpressionAttributeNames: names,
          ConditionExpression: '#version = :v AND #isActive = :true',
        },
      }], [event]);
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'PEOPLE_GROUP_VERSION_CONFLICT', message: 'The group was changed by someone else; refresh and retry', meta: { groupId: group.groupId } });
      }
      throw err;
    }
  }
}

function toMember(s: Student) {
  return {
    studentId: s.studentId,
    firstName: s.firstName,
    lastName: s.lastName,
    ...(s.studentNumber && { studentNumber: s.studentNumber }),
    ...(s.currentGradeLevel && { currentGradeLevel: s.currentGradeLevel }),
    status: s.status,
  };
}
