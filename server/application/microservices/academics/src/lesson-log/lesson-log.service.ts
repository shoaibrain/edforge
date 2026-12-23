import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import {
  LESSON_COVERAGE_PAGE_DEFAULT,
  LESSON_COVERAGE_SECTIONS_MAX,
  LESSONS_PER_SECTION_MAX,
  type CreateLessonDto,
  type LessonCoverageDto,
  type LessonPlanDto,
  type LessonPlanTopicDto,
  type ReorderLessonPlanDto,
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

/** #2389 — one row per classroom, written by the first reorder. */
export interface LessonOrderEntity extends BaseEntity {
  entityType: 'LESSON_ORDER';
  schoolId: string;
  sectionId: string;
  lessonIds: string[];
}

/** School leaders who keep any classroom's log; a Teacher keeps the classrooms in their own scope. */
const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

/** Classrooms whose lessons the coverage read fetches at the same time. */
const COVERAGE_READS_AT_ONCE = 10;

/**
 * #1779 — a classroom's lesson plan and syllabus-coverage log. A Teacher of
 * the classroom or a school leader plans lessons and marks each covered on the
 * day it was taught; staff with the classroom in scope read the log and its
 * coverage counts. Families do not see it. Off (404) until `acadLessonLog` is on.
 *
 * #2389 — the lesson plan reads the same lessons as ordered topics, lets the
 * same writers reorder them, and gives school leaders counts per classroom.
 * Those three also need `acadLessonPlan`.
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
    await this.assertReader(client, schoolId, sectionId, context);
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

  async plan(schoolId: string, sectionId: string, context: RequestContext): Promise<LessonPlanDto> {
    await this.assertPlanOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const section = await this.assertReader(client, schoolId, sectionId, context);
    const [rows, order, today] = await Promise.all([
      this.topics(client, schoolId, sectionId, context),
      this.orderOf(client, schoolId, sectionId, context),
      this.schoolToday(schoolId, context),
    ]);
    return toPlan(section, sectionId, inPlanOrder(rows, order?.lessonIds), order?.version ?? 0, today);
  }

  /** Replaces the classroom's topic order. The lessons themselves are not written. */
  async reorder(schoolId: string, sectionId: string, dto: ReorderLessonPlanDto, context: RequestContext): Promise<LessonPlanDto> {
    await this.assertPlanOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const section = await this.assertWriter(client, schoolId, sectionId, context);
    const [rows, existing, today] = await Promise.all([
      this.topics(client, schoolId, sectionId, context),
      this.orderOf(client, schoolId, sectionId, context),
      this.schoolToday(schoolId, context),
    ]);
    const was = existing?.version ?? 0;
    if (was !== dto.version) throw planChanged(was);
    const wanted = new Set(dto.lessonIds);
    if (wanted.size !== dto.lessonIds.length || wanted.size !== rows.length || rows.some((r) => !wanted.has(r.lessonId))) {
      throw new BadRequestException({ code: 'LESSON_PLAN_INCOMPLETE', message: 'Send every lesson of this classroom once, in the new order; reload the plan and try again' });
    }
    const now = new Date().toISOString();
    const row: LessonOrderEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.lessonOrder(schoolId, sectionId),
      entityType: 'LESSON_ORDER',
      schoolId,
      sectionId,
      lessonIds: dto.lessonIds,
      createdAt: existing?.createdAt ?? now,
      createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: was + 1,
    };
    try {
      await this.audit.commit(client, context, [{
        Put: {
          TableName: this.dynamoDb.getTableName(),
          Item: row,
          ...(existing
            ? { ConditionExpression: '#version = :was', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':was': was } }
            : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
        },
      }], [{ schoolId, action: 'LESSON_PLAN_REORDERED', target: { type: 'lesson_plan', id: sectionId }, before: { lessons: existing?.lessonIds.length ?? 0, version: was }, after: { lessons: row.lessonIds.length, version: row.version } }]);
    } catch (error) {
      throw conditionFailed(error) ? planChanged() : error;
    }
    return toPlan(section, sectionId, inPlanOrder(rows, row.lessonIds), row.version, today);
  }

  /**
   * How far each classroom of the year is, for school leaders: counts and the
   * last day taught, nothing per teacher. One page of classrooms at a time, in
   * class order; lessons are read only for the classrooms on the page.
   */
  async coverage(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
    page: { cursor?: string; limit?: number } = {},
  ): Promise<LessonCoverageDto> {
    await this.assertPlanOn(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school' || !LEADER_ROLES.has(scope.role ?? context.role)) {
      throw new ForbiddenException({ code: 'LESSON_COVERAGE_NOT_ALLOWED', message: 'Only school leaders read coverage across classrooms' });
    }
    const after = page.cursor === undefined ? undefined : fromCursor(page.cursor);
    const limit = page.limit ?? LESSON_COVERAGE_PAGE_DEFAULT;
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const [sections, today] = await Promise.all([
      this.query<CourseSection>(
        client,
        `SECTION#${schoolId}#`,
        context,
        (s) => (s.entityType ?? 'SECTION') === 'SECTION' && s.isActive !== false && s.academicYearId === academicYearId,
        LESSON_COVERAGE_SECTIONS_MAX,
      ),
      this.schoolToday(schoolId, context),
    ]);
    if (sections.more) {
      throw new ConflictException({ code: 'LESSON_COVERAGE_TOO_LARGE', message: `Coverage reads at most ${LESSON_COVERAGE_SECTIONS_MAX} classrooms of a year`, meta: { max: LESSON_COVERAGE_SECTIONS_MAX } });
    }
    const ordered = sections.rows.sort((a, b) => byClass(classKey(a), classKey(b)));
    const rest = after ? ordered.filter((s) => byClass(classKey(s), after) > 0) : ordered;
    const shown = rest.slice(0, limit);

    const items: LessonCoverageDto['sections'] = [];
    for (let i = 0; i < shown.length; i += COVERAGE_READS_AT_ONCE) {
      items.push(...(await Promise.all(shown.slice(i, i + COVERAGE_READS_AT_ONCE).map(async (s) => {
        const lessons = await this.liveUpTo(client, schoolId, s.sectionId, context);
        return {
          sectionId: s.sectionId,
          ...(s.sectionNumber && { sectionNumber: s.sectionNumber }),
          ...(s.sectionName && { sectionName: s.sectionName }),
          ...(s.gradeLevel && { gradeLevel: s.gradeLevel }),
          ...(s.courseId && { courseId: s.courseId }),
          ...(s.courseName && { courseName: s.courseName }),
          ...counts(lessons.rows, today),
          ...(lessons.more && { truncated: true }),
        };
      }))));
    }
    return {
      schoolId,
      academicYearId,
      today,
      sections: items,
      ...(rest.length > shown.length && { nextCursor: toCursor(classKey(shown[shown.length - 1])) }),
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

  private async assertPlanOn(context: RequestContext): Promise<void> {
    await this.assertOn(context);
    if (!(await academicFlagOn('acadLessonPlan', context.tenantId))) {
      throw new NotFoundException({ code: 'LESSON_PLAN_DISABLED', message: 'The lesson plan is not turned on for this school' });
    }
  }

  private async live(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<LessonEntity[]> {
    return (await this.query<LessonEntity>(client, `LESSON#${schoolId}#${sectionId}#`, context, isLive)).rows;
  }

  private liveUpTo(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<{ rows: LessonEntity[]; more: boolean }> {
    return this.query<LessonEntity>(client, `LESSON#${schoolId}#${sectionId}#`, context, isLive, LESSONS_PER_SECTION_MAX);
  }

  /** The plan's lessons; a classroom over the cap is refused rather than shown in part. */
  private async topics(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<LessonEntity[]> {
    const { rows, more } = await this.liveUpTo(client, schoolId, sectionId, context);
    if (more) {
      throw new ConflictException({ code: 'LESSON_PLAN_TOO_LARGE', message: `A lesson plan holds at most ${LESSONS_PER_SECTION_MAX} lessons; remove some from the lesson log`, meta: { max: LESSONS_PER_SECTION_MAX } });
    }
    return rows;
  }

  /** Rows under the prefix that `keep` accepts; stops at `max` of them and says whether more exist. */
  private async query<T>(
    client: DynamoDBDocumentClient,
    prefix: string,
    context: RequestContext,
    keep: (row: T) => boolean,
    max = Number.POSITIVE_INFINITY,
  ): Promise<{ rows: T[]; more: boolean }> {
    const rows: T[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': context.tenantId, ':p': prefix },
        ExclusiveStartKey: startKey,
      }));
      rows.push(...((r.Items ?? []) as T[]).filter(keep));
      if (rows.length > max) return { rows: rows.slice(0, max), more: true };
      startKey = r.LastEvaluatedKey;
    } while (startKey);
    return { rows, more: false };
  }

  private async orderOf(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<LessonOrderEntity | undefined> {
    const row = await this.dynamoDb.getItem<LessonOrderEntity>(client, context.tenantId, EntityKeyBuilder.lessonOrder(schoolId, sectionId), true);
    return row?.entityType === 'LESSON_ORDER' ? row : undefined;
  }

  /** Staff with the classroom in scope; families never. */
  private async assertReader(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<CourseSection> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student' || !this.dataScope.isSectionInScope(scope, sectionId)) throw outOfScope();
    const section = await this.sectionAt(client, schoolId, sectionId, context);
    if (!section) throw outOfScope();
    return section;
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, lessonId: string, context: RequestContext): Promise<LessonEntity> {
    const row = await this.dynamoDb.getItem<LessonEntity>(client, context.tenantId, EntityKeyBuilder.lesson(schoolId, sectionId, lessonId), true);
    if (!row || row.entityType !== 'LESSON' || row.isActive !== true) {
      throw new NotFoundException({ code: 'LESSON_NOT_FOUND', message: 'No such lesson in this classroom', meta: { lessonId } });
    }
    return row;
  }

  /** A Teacher of the classroom, or a school leader at this school. */
  private async assertWriter(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<CourseSection> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    const teacher = role === 'Teacher' && scope.type === 'section' && this.dataScope.isSectionInScope(scope, sectionId);
    const leader = !!role && LEADER_ROLES.has(role) && scope.type === 'school';
    if (!teacher && !leader) {
      throw new ForbiddenException({ code: 'LESSON_WRITE_NOT_ALLOWED', message: 'Only a teacher of this classroom or a school leader keeps its lesson log' });
    }
    const section = await this.sectionAt(client, schoolId, sectionId, context);
    if (!section) throw outOfScope();
    return section;
  }

  private async sectionAt(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<CourseSection | undefined> {
    const section = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    return section && section.isActive !== false && (section.entityType ?? 'SECTION') === 'SECTION' ? section : undefined;
  }

  private async assertNotFuture(date: string, context: RequestContext): Promise<void> {
    const today = await this.today(context);
    if (date > today) throw new BadRequestException({ code: 'LESSON_COVERED_IN_FUTURE', message: 'A lesson is marked covered on or before today', meta: { date, today } });
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }

  /** Today where the school is; the workspace's time zone if the school record cannot be read. */
  private async schoolToday(schoolId: string, context: RequestContext): Promise<string> {
    const school = await this.identityClient.getSchool(schoolId, context).catch(() => undefined);
    return school?.timezone ? localIsoDate(school.timezone) : this.today(context);
  }
}

/** Planned lessons by date, unplanned ones after them, then by when they were added. */
function byPlan(a: LessonEntity, b: LessonEntity): number {
  if (a.plannedOn !== b.plannedOn) return !a.plannedOn ? 1 : !b.plannedOn ? -1 : a.plannedOn.localeCompare(b.plannedOn);
  return a.createdAt.localeCompare(b.createdAt);
}

/** The saved order; lessons added since go after it in date order, removed ones drop out. */
function inPlanOrder(rows: LessonEntity[], lessonIds: string[] = []): LessonEntity[] {
  const at = new Map(lessonIds.map((id, i) => [id, i]));
  return [...rows].sort((a, b) => (at.get(a.lessonId) ?? lessonIds.length) - (at.get(b.lessonId) ?? lessonIds.length) || byPlan(a, b));
}

function isSlipped(e: LessonEntity, today: string): boolean {
  return !e.coveredOn && !!e.plannedOn && e.plannedOn < today;
}

function counts(rows: LessonEntity[], today: string): LessonPlanDto['summary'] {
  const taughtOn = rows.flatMap((r) => (r.coveredOn ? [r.coveredOn] : [])).sort();
  return {
    planned: rows.length,
    taught: taughtOn.length,
    slipped: rows.filter((r) => isSlipped(r, today)).length,
    ...(taughtOn.length && { lastTaughtOn: taughtOn[taughtOn.length - 1] }),
  };
}

function toPlan(section: CourseSection, sectionId: string, rows: LessonEntity[], version: number, today: string): LessonPlanDto {
  const nextId = rows.find((r) => !r.coveredOn)?.lessonId;
  const topics = rows.map((r): LessonPlanTopicDto => {
    const slipped = isSlipped(r, today);
    const state = r.coveredOn ? 'taught' : r.lessonId === nextId ? 'next' : slipped ? 'slipped' : 'planned';
    return { ...toDto(r), state, slipped };
  });
  return {
    sectionId,
    ...(section.courseId && { courseId: section.courseId }),
    ...(section.courseName && { courseName: section.courseName }),
    version,
    today,
    ...(nextId && { nextLessonId: nextId }),
    topics,
    summary: counts(rows, today),
  };
}

/** Where a classroom sorts: grade, course, section number, then id so that no two tie. */
type ClassKey = [gradeLevel: string, courseName: string, sectionNumber: string, sectionId: string];

function classKey(s: CourseSection): ClassKey {
  return [s.gradeLevel ?? '', s.courseName ?? '', s.sectionNumber ?? '', s.sectionId];
}

function byClass(a: ClassKey, b: ClassKey): number {
  return a[0].localeCompare(b[0], 'en', { numeric: true })
    || a[1].localeCompare(b[1], 'en')
    || a[2].localeCompare(b[2], 'en', { numeric: true })
    || a[3].localeCompare(b[3], 'en');
}

/** The cursor is the last classroom's sort key, so a classroom closed between pages does not break it. */
function toCursor(key: ClassKey): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

function fromCursor(cursor: string): ClassKey {
  try {
    const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(key) && key.length === 4 && key.every((part) => typeof part === 'string')) return key as ClassKey;
  } catch {
    // Refused below.
  }
  throw new BadRequestException({ code: 'LESSON_COVERAGE_CURSOR_INVALID', message: 'Start the coverage list again from the first page' });
}

function isLive(e: LessonEntity): boolean {
  return e.entityType === 'LESSON' && e.isActive === true;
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

function planChanged(version?: number): ConflictException {
  return new ConflictException({ code: 'LESSON_PLAN_CHANGED', message: 'The order was changed by someone else; reload the plan', ...(version !== undefined && { meta: { version } }) });
}

function conditionFailed(error: unknown): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'ConditionalCheckFailedException' || !!e?.CancellationReasons?.some((r) => r?.Code === 'ConditionalCheckFailed');
}
