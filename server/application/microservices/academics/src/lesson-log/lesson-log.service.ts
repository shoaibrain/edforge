import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import {
  LESSONS_PER_SECTION_MAX,
  type CreateLessonDto,
  type LessonListDto,
  type LessonResponseDto,
  type UpdateLessonDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';

export interface LessonEntity extends BaseEntity {
  entityType: 'LESSON';
  schoolId: string;
  sectionId: string;
  lessonId: string;
  title: string;
  unit?: string;
  plannedOn?: string;
  notes?: string;
  coveredOn?: string;
  coveredBy?: string;
  isActive: boolean;
}

/** School leaders who keep any classroom's log; a Teacher keeps the classrooms in their own scope. */
const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

/**
 * #1779 — a classroom's lesson plan and syllabus-coverage log. A Teacher of
 * the classroom or a school leader plans lessons and marks each covered on the
 * day it was taught; staff with the classroom in scope read the log and its
 * coverage counts. Families do not see it. Off (404) until `acadLessonLog` is on.
 */
@Injectable()
export class LessonLogService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly audit: AcademicAuditService,
  ) {}

  async list(schoolId: string, sectionId: string, context: RequestContext): Promise<LessonListDto> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student' || !this.dataScope.isSectionInScope(scope, sectionId) || !(await this.sectionAt(client, schoolId, sectionId, context))) {
      throw outOfScope();
    }
    const rows = await this.live(client, schoolId, sectionId, context);
    const today = await this.today(context);
    const items = rows.sort(byPlan).map(toDto);
    return {
      items,
      coverage: {
        total: rows.length,
        covered: rows.filter((r) => r.coveredOn).length,
        overdue: rows.filter((r) => !r.coveredOn && r.plannedOn && r.plannedOn < today).length,
      },
    };
  }

  async create(schoolId: string, sectionId: string, dto: CreateLessonDto, context: RequestContext): Promise<LessonResponseDto> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    await this.assertWriter(client, schoolId, sectionId, context);
    if (dto.coveredOn) await this.assertNotFuture(dto.coveredOn, context);
    if ((await this.live(client, schoolId, sectionId, context)).length >= LESSONS_PER_SECTION_MAX) {
      throw new ConflictException({ code: 'LESSONS_TOO_MANY', message: `A classroom keeps at most ${LESSONS_PER_SECTION_MAX} lessons`, meta: { max: LESSONS_PER_SECTION_MAX } });
    }
    const now = new Date().toISOString();
    const lessonId = randomUUID();
    const row: LessonEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.lesson(schoolId, sectionId, lessonId),
      entityType: 'LESSON',
      schoolId,
      sectionId,
      lessonId,
      title: dto.title,
      ...(dto.unit && { unit: dto.unit }),
      ...(dto.plannedOn && { plannedOn: dto.plannedOn }),
      ...(dto.notes && { notes: dto.notes }),
      ...(dto.coveredOn && { coveredOn: dto.coveredOn, coveredBy: context.userId }),
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }], [{
      schoolId, action: 'LESSON_PLANNED', target: { type: 'lesson', id: lessonId }, after: { sectionId, title: row.title, plannedOn: row.plannedOn ?? null, coveredOn: row.coveredOn ?? null },
    }]);
    return toDto(row);
  }

  async update(schoolId: string, sectionId: string, lessonId: string, dto: UpdateLessonDto, context: RequestContext): Promise<LessonResponseDto> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    await this.assertWriter(client, schoolId, sectionId, context);
    const existing = await this.load(client, schoolId, sectionId, lessonId, context);
    if (existing.version !== dto.version) throw changed(existing.version);
    if (dto.coveredOn) await this.assertNotFuture(dto.coveredOn, context);

    const next: LessonEntity = { ...existing };
    if (dto.title !== undefined) next.title = dto.title;
    for (const field of ['unit', 'plannedOn', 'notes'] as const) {
      const value = dto[field];
      if (value === null) delete next[field];
      else if (value !== undefined) next[field] = value;
    }
    if (dto.coveredOn === null) {
      delete next.coveredOn;
      delete next.coveredBy;
    } else if (dto.coveredOn !== undefined && dto.coveredOn !== existing.coveredOn) {
      next.coveredOn = dto.coveredOn;
      next.coveredBy = context.userId;
    }
    next.updatedAt = new Date().toISOString();
    next.updatedBy = context.userId;
    next.version = existing.version + 1;

    const action = !existing.coveredOn && next.coveredOn ? 'LESSON_COVERED' : existing.coveredOn && !next.coveredOn ? 'LESSON_UNCOVERED' : 'LESSON_UPDATED';
    try {
      await this.audit.commit(client, context, [{
        Put: {
          TableName: this.dynamoDb.getTableName(),
          Item: next,
          ConditionExpression: '#version = :was AND isActive = :on',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':was': existing.version, ':on': true },
        },
      }], [{ schoolId, action, target: { type: 'lesson', id: lessonId }, before: summary(existing), after: summary(next) }]);
    } catch (error) {
      throw conditionFailed(error) ? changed() : error;
    }
    return toDto(next);
  }

  async remove(schoolId: string, sectionId: string, lessonId: string, context: RequestContext): Promise<void> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    await this.assertWriter(client, schoolId, sectionId, context);
    const existing = await this.load(client, schoolId, sectionId, lessonId, context);
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDb.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: existing.entityKey },
          UpdateExpression: 'SET isActive = :off, updatedAt = :now, updatedBy = :by, #version = #version + :one',
          ConditionExpression: '#version = :was AND isActive = :on',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':off': false, ':on': true, ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':was': existing.version },
        },
      }], [{ schoolId, action: 'LESSON_REMOVED', target: { type: 'lesson', id: lessonId }, before: summary(existing) }]);
    } catch (error) {
      throw conditionFailed(error) ? changed() : error;
    }
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadLessonLog', context.tenantId))) {
      throw new NotFoundException({ code: 'LESSON_LOG_DISABLED', message: 'The lesson log is not turned on for this school' });
    }
  }

  private async live(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<LessonEntity[]> {
    const rows: LessonEntity[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        FilterExpression: 'isActive = :live',
        ExpressionAttributeValues: { ':t': context.tenantId, ':p': `LESSON#${schoolId}#${sectionId}#`, ':live': true },
        ExclusiveStartKey: startKey,
      }));
      rows.push(...((r.Items ?? []) as LessonEntity[]).filter((e) => e.entityType === 'LESSON'));
      startKey = r.LastEvaluatedKey;
    } while (startKey);
    return rows;
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, lessonId: string, context: RequestContext): Promise<LessonEntity> {
    const row = await this.dynamoDb.getItem<LessonEntity>(client, context.tenantId, EntityKeyBuilder.lesson(schoolId, sectionId, lessonId), true);
    if (!row || row.entityType !== 'LESSON' || row.isActive !== true) {
      throw new NotFoundException({ code: 'LESSON_NOT_FOUND', message: 'No such lesson in this classroom', meta: { lessonId } });
    }
    return row;
  }

  /** A Teacher of the classroom, or a school leader at this school. */
  private async assertWriter(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    const teacher = role === 'Teacher' && scope.type === 'section' && this.dataScope.isSectionInScope(scope, sectionId);
    const leader = !!role && LEADER_ROLES.has(role) && scope.type === 'school';
    if (!teacher && !leader) {
      throw new ForbiddenException({ code: 'LESSON_WRITE_NOT_ALLOWED', message: 'Only a teacher of this classroom or a school leader keeps its lesson log' });
    }
    if (!(await this.sectionAt(client, schoolId, sectionId, context))) throw outOfScope();
  }

  private async sectionAt(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<boolean> {
    const section = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    return !!section && section.isActive !== false && (section.entityType ?? 'SECTION') === 'SECTION';
  }

  private async assertNotFuture(date: string, context: RequestContext): Promise<void> {
    const today = await this.today(context);
    if (date > today) throw new BadRequestException({ code: 'LESSON_COVERED_IN_FUTURE', message: 'A lesson is marked covered on or before today', meta: { date, today } });
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }
}

/** Planned lessons by date, unplanned ones after them, then by when they were added. */
function byPlan(a: LessonEntity, b: LessonEntity): number {
  if (a.plannedOn !== b.plannedOn) return !a.plannedOn ? 1 : !b.plannedOn ? -1 : a.plannedOn.localeCompare(b.plannedOn);
  return a.createdAt.localeCompare(b.createdAt);
}

function toDto(e: LessonEntity): LessonResponseDto {
  return {
    lessonId: e.lessonId,
    sectionId: e.sectionId,
    title: e.title,
    ...(e.unit && { unit: e.unit }),
    ...(e.plannedOn && { plannedOn: e.plannedOn }),
    ...(e.notes && { notes: e.notes }),
    ...(e.coveredOn && { coveredOn: e.coveredOn }),
    ...(e.coveredBy && { coveredBy: e.coveredBy }),
    updatedAt: e.updatedAt,
    version: e.version,
  };
}

function summary(e: LessonEntity): Record<string, unknown> {
  return { sectionId: e.sectionId, title: e.title, unit: e.unit ?? null, plannedOn: e.plannedOn ?? null, coveredOn: e.coveredOn ?? null };
}

function outOfScope(): ForbiddenException {
  return new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
}

function changed(version?: number): ConflictException {
  return new ConflictException({ code: 'LESSON_CHANGED', message: 'This lesson was changed by someone else; reload it', ...(version !== undefined && { meta: { version } }) });
}

function conditionFailed(error: unknown): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'ConditionalCheckFailedException' || !!e?.CancellationReasons?.some((r) => r?.Code === 'ConditionalCheckFailed');
}
