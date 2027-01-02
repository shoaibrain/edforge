/**
 * ExamCourses Service — Sprint A.3.6
 *
 * Per-exam per-course CRUD. Validates Course FK via direct DDB GetItem
 * (no circular service-injection between ExamsModule + CoursesModule).
 * Denormalizes Course.courseName + courseCode + academicSubject at write
 * time so A.4 term-aggregation doesn't need extra GetItems per row.
 *
 * @see docs/pilot-greenlight/a3-sprint-plan.md §4 A.3.6
 */

import { Injectable, Logger, Optional, NotFoundException, BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import { v4 as uuid } from 'uuid';
import { getArchetypeDefaults } from '@aibrains/shared-types';
import { decodeKey, queryEveryPage, asked } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import { StandardAlignmentService } from '../standards/standard-alignment.service';
import {
  ExamCourse,
  createExamCourseEntity,
} from '../common/entities/exam-course.entity';
import type { ExamScore } from '../common/entities/exam-score.entity';
import { Course } from '../common/entities/course.entity';
import { Exam } from '../common/entities/exam.entity';
import {
  EntityKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateExamCourseDto,
  UpdateExamCourseDto,
  ExamCourseResponseDto,
  defaultPassingMarks,
} from '@aibrains/shared-types';
import { examCourseEntityToDto } from '../common/mappers/exam-course.mapper';
import { assertPaperSitting } from './paper-sitting';
import { paperScheduleWarnings, type ExamScheduleWarning, type PaperSitting } from './exam-schedule-warnings';
import { IdentityClientService } from '../common/services/identity-client.service';
import { acceptsExamCourseMutations, isExamTombstoned } from './exam-state-machine';
import { isAtCheckedSchool } from '../common/school-boundary';

const partsKey = (parts?: ExamCourse['components']): string =>
  JSON.stringify((parts ?? []).map((p) => [p.code, p.label, p.fullMarks, p.passMarks]));

@Injectable()
export class ExamCoursesService {
  private readonly logger = new Logger(ExamCoursesService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly alignment: StandardAlignmentService,
    @Optional() private readonly identityClient?: IdentityClientService,
  ) {}

  /** #1869 — advice, never a block: the school owns its calendar. A failed lookup returns no warnings. */
  private async scheduleWarnings(
    context: RequestContext,
    exam: Pick<Exam, 'schoolId' | 'gradeLevels'>,
    sitting: PaperSitting,
    papers: Array<ExamCourse & { isActive?: boolean }>,
    selfId?: string,
    courseGrades?: string[],
  ): Promise<ExamScheduleWarning[]> {
    if (!sitting.sittingDate) return [];
    try {
      const examGrades = exam.gradeLevels ?? [];
      const own = (courseGrades ?? []).filter((g) => examGrades.length === 0 || examGrades.includes(g));
      const paperGrades = own.length > 0 ? own : examGrades;
      const day = this.identityClient ? await this.identityClient.getShiftDay(exam.schoolId, sitting.sittingDate, context) : null;
      const active = papers.filter((p) => p.isActive !== false);
      const others = await this.withPaperGrades(context, exam.schoolId, examGrades, active, sitting);
      return paperScheduleWarnings({
        sitting,
        examGrades: paperGrades,
        others,
        selfId,
        day,
      });
    } catch (err) {
      this.logger.warn(`schedule warnings unavailable: ${(err as Error).message}`);
      return [];
    }
  }

  /** #1925 — grades of each paper that sits on the same date (one course read per paper); a failed read leaves the grades unknown, which keeps the warning. */
  private async withPaperGrades(
    context: RequestContext,
    schoolId: string,
    examGrades: string[],
    papers: Array<ExamCourse & { isActive?: boolean }>,
    sitting: PaperSitting,
  ): Promise<Array<ExamCourse & { gradeLevels?: string[] }>> {
    const sameDay = papers.filter((p) => p.sittingDate === sitting.sittingDate);
    if (sameDay.length === 0) return papers;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const grades = new Map<string, string[]>();
    await Promise.all(sameDay.map(async (p) => {
      const course = await this.dynamoDBClient
        .getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, p.courseId))
        .catch(() => null);
      const own = (course?.gradeLevels ?? []).filter((g) => examGrades.length === 0 || examGrades.includes(g));
      if (own.length > 0) grades.set(p.examCourseId, own);
    }));
    return papers.map((p) => (grades.has(p.examCourseId) ? { ...p, gradeLevels: grades.get(p.examCourseId) } : p));
  }

  /** The archetype's pass line (PABSON 35%) scaled to the paper's full marks (#1741). */
  private async defaultPassingMarksFor(tenantId: string, maxMarks: number): Promise<number> {
    const archetype = await resolveArchetypeOrDegrade(
      this.tenantMetadataReader ??= new TenantMetadataReaderService(),
      tenantId,
      this.logger,
      'using the national 35% pass line',
    );
    let pct: number | undefined;
    try {
      pct = archetype ? getArchetypeDefaults(archetype).promotionDefaults.passingThresholdPct : undefined;
    } catch {
      pct = undefined;
    }
    return defaultPassingMarks(maxMarks, pct);
  }
  private tenantMetadataReader?: TenantMetadataReaderService;

  // ============================================================================
  // CREATE
  // ============================================================================

  async addExamCourse(
    examId: string,
    dto: CreateExamCourseDto,
    context: RequestContext,
  ): Promise<ExamCourseResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // 1. Validate Exam exists + accepts ExamCourse mutations
    const exam = await this.dynamoDBClient.getItem<Exam>(
      client,
      context.tenantId,
      EntityKeyBuilder.exam(dto.schoolId, examId),
    );
    if (!exam) {
      throw new NotFoundException({
        errorCode: 'EXAM_NOT_FOUND',
        message: `Exam ${examId} not found in school ${dto.schoolId}`,
      });
    }
    if (isExamTombstoned(exam)) {
      throw new ConflictException({
        errorCode: 'EXAM_TOMBSTONED',
        message: `Cannot add courses to a deleted exam (examId=${examId})`,
      });
    }
    if (!acceptsExamCourseMutations(exam.status)) {
      throw new ConflictException({
        errorCode: 'EXAM_LOCKED',
        message: `Cannot modify exam courses while exam.status=${exam.status} (accepts: draft, scheduled)`,
        currentStatus: exam.status,
      });
    }

    // 2. Validate Course exists via direct GetItem (no circular service inject)
    const course = await this.dynamoDBClient.getItem<Course>(
      client,
      context.tenantId,
      EntityKeyBuilder.course(dto.schoolId, dto.courseId),
    );
    if (!course) {
      throw new NotFoundException({
        errorCode: 'COURSE_NOT_FOUND',
        message: `Course ${dto.courseId} not found in school ${dto.schoolId}`,
      });
    }

    // ELS.2 — Course.gradeLevels must overlap with Exam.gradeLevels. Stops
    // operators from attaching a Grade 8 course to a Grade 2 exam, which
    // downstream would either produce empty rosters (no enrollments at the
    // shared grade) or score-sheet entries against off-scope students.
    // Skip when either side is missing/empty (pre-ELS.1 legacy exams, or
    // courses without a curated gradeLevels list — both fall through to
    // the legacy "all-grades" behavior).
    if (
      Array.isArray(exam.gradeLevels) &&
      exam.gradeLevels.length > 0 &&
      Array.isArray(course.gradeLevels) &&
      course.gradeLevels.length > 0
    ) {
      const examSet = new Set(exam.gradeLevels);
      const overlap = course.gradeLevels.some((g) => examSet.has(g));
      if (!overlap) {
        throw new BadRequestException({
          errorCode: 'EXAM_COURSE_GRADE_MISMATCH',
          message:
            `Course ${dto.courseId} gradeLevels [${course.gradeLevels.join(', ')}] ` +
            `do not overlap with exam.gradeLevels [${exam.gradeLevels.join(', ')}]`,
          courseGradeLevels: course.gradeLevels,
          examGradeLevels: exam.gradeLevels,
        });
      }
    }

    // 3. Validate passingMarks ≤ maxMarks (defensive; Zod refine already enforces on create)
    const passingMarks = dto.passingMarks ?? await this.defaultPassingMarksFor(context.tenantId, dto.maxMarks);
    if (passingMarks > dto.maxMarks) {
      throw new BadRequestException({
        errorCode: 'PASSING_MARKS_EXCEEDS_MAX',
        message: `passingMarks (${passingMarks}) must not exceed maxMarks (${dto.maxMarks})`,
      });
    }

    assertPaperSitting(exam, dto);

    const sameCourse = await this.dynamoDBClient.queryGSI<ExamCourse & { isActive?: boolean }>(
      client, 'GSI2', `exam#${examId}`, 'course#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, 200, true,
    );
    if (sameCourse.items.some((ec) => ec.courseId === dto.courseId && ec.isActive !== false)) {
      throw new ConflictException({
        errorCode: 'EXAM_COURSE_DUPLICATE',
        message: `Course ${dto.courseId} is already a paper of this exam`,
      });
    }

    await this.alignment.check(client, dto.schoolId, dto.learningStandardIds, context, { field: 'learningStandardIds', route: 'exam-courses.create' });
    const now = new Date().toISOString();
    const examCourseId = uuid();

    const entity = createExamCourseEntity(context.tenantId, examCourseId, examId, dto.schoolId, {
      courseId: dto.courseId,
      // Denormalized at write
      courseName: course.courseName,
      courseCode: course.courseCode,
      academicSubject: course.academicSubject,
      subjectArea: course.subjectArea,
      maxMarks: dto.maxMarks,
      passingMarks,
      creditHours: dto.creditHours,
      components: dto.components,
      ...(dto.learningStandardIds?.length && { learningStandardIds: [...new Set(dto.learningStandardIds)] }),
      ...(dto.sittingDate && { sittingDate: dto.sittingDate }),
      ...(dto.startTime && { startTime: dto.startTime }),
      ...(dto.endTime && { endTime: dto.endTime }),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });

    await this.dynamoDBClient.putItem(client, entity);

    this.eventsService.publishExamCourseAdded(
      context.tenantId,
      examCourseId,
      examId,
      dto.schoolId,
      dto.courseId,
    ).catch(err => this.logger.error('Failed to publish ExamCourseAdded event', err));

    const warnings = await this.scheduleWarnings(context, exam, dto, sameCourse.items, undefined, course.gradeLevels);
    return { ...examCourseEntityToDto(entity), ...(warnings.length > 0 && { warnings }) };
  }

  // ============================================================================
  // READ
  // ============================================================================

  async getExamCourse(
    examId: string,
    examCourseId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<ExamCourseResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.assertExamAtSchool(client, examId, context, schoolId);
    const ec = await this.dynamoDBClient.getItem<ExamCourse>(
      client,
      context.tenantId,
      EntityKeyBuilder.examCourse(examId, examCourseId),
    );
    if (!ec || (schoolId && ec.schoolId && ec.schoolId !== schoolId)) {
      throw new NotFoundException(`ExamCourse ${examCourseId} not found in exam ${examId}`);
    }
    return examCourseEntityToDto(ec);
  }

  async listExamCourses(
    examId: string,
    context: RequestContext,
    schoolId?: string,
    limit: number = 100,
  ): Promise<PaginatedResult<ExamCourseResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.assertExamAtSchool(client, examId, context, schoolId);

    const result = await this.dynamoDBClient.queryGSI<ExamCourse>(
      client,
      'GSI2',
      `exam#${examId}`,
      'course#',
      'begins_with',
      'tenantId = :tenantId',
      { ':tenantId': context.tenantId },
      undefined,
      limit,
      true,
    );

    return {
      items: result.items
        .filter(ec => !schoolId || !ec.schoolId || ec.schoolId === schoolId)
        .map(examCourseEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /** Behind `acadExamPaperSetters`; the setter must be on the school's current staff. */
  private async assertMaySetSetter(schoolId: string, staffId: string | null, context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadExamPaperSetters', context.tenantId))) {
      throw new ConflictException({ errorCode: 'EXAM_PAPER_SETTERS_DISABLED', message: 'Choosing who writes a paper is not turned on' });
    }
    if (staffId === null) return;
    if (!this.identityClient) throw new ServiceUnavailableException({ errorCode: 'STAFF_UNAVAILABLE', message: 'Unable to check the staff list; please retry' });
    let cursor: string | undefined;
    do {
      const page = await this.identityClient.getSchoolStaff(schoolId, context, { employmentStatus: 'active', limit: 100, ...(cursor && { cursor }) });
      if ((page.items ?? []).some((s) => s.staffId === staffId)) return;
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    throw new BadRequestException({ errorCode: 'STAFF_NOT_FOUND', message: "This person is not on the school's current staff" });
  }

  /** The papers are read by exam id alone, so the exam must be found at the school the caller was checked at. */
  private async assertExamAtSchool(client: any, examId: string, context: RequestContext, schoolId?: string): Promise<void> {
    if (!schoolId) {
      if (context.role === 'TenantAdmin') return;
      throw new NotFoundException(`Exam ${examId} not found`);
    }
    const exam = await this.dynamoDBClient.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || (exam.status === 'draft' && !(await this.canSeeDrafts(schoolId, context)))) {
      throw new NotFoundException(`Exam ${examId} not found`);
    }
  }

  /** #1927 — the same rule as the exam read: a draft is private to the staff who set exams up. */
  private async canSeeDrafts(schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    if (typeof this.identityClient?.checkPermission !== 'function') return false;
    const decision = asked(await this.identityClient.checkPermission(context.userId, 'exams', 'create', schoolId, context));
    return !!decision?.allowed;
  }

  private async hasMarks(client: any, context: RequestContext, paper: ExamCourse): Promise<boolean> {
    const rows = await queryEveryPage<ExamScore>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<ExamScore>(
        client, 'GSI1', `tenant#${context.tenantId}#school#${paper.schoolId}`, `exam-score#${paper.examId}#${paper.examCourseId}#`,
        'begins_with', undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    return rows.some((row) => row.isActive !== false);
  }

  // ============================================================================
  // UPDATE
  // ============================================================================

  async updateExamCourse(
    examId: string,
    examCourseId: string,
    dto: UpdateExamCourseDto,
    context: RequestContext,
    schoolId?: string,
  ): Promise<ExamCourseResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.examCourse(examId, examCourseId);

    const existing = await this.dynamoDBClient.getItem<ExamCourse>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing || !isAtCheckedSchool(existing, schoolId, context)) {
      throw new NotFoundException(`ExamCourse ${examCourseId} not found`);
    }

    // Guard: parent Exam must accept mutations
    const exam = await this.dynamoDBClient.getItem<Exam>(
      client,
      context.tenantId,
      EntityKeyBuilder.exam(existing.schoolId, examId),
    );
    if (!exam) {
      throw new NotFoundException(`Parent exam ${examId} not found`);
    }
    if (isExamTombstoned(exam)) {
      throw new ConflictException({
        errorCode: 'EXAM_TOMBSTONED',
        message: `Cannot modify courses of a deleted exam (examId=${examId})`,
      });
    }
    if (!acceptsExamCourseMutations(exam.status)) {
      throw new ConflictException({
        errorCode: 'EXAM_LOCKED',
        message: `Cannot modify exam courses while exam.status=${exam.status}`,
        currentStatus: exam.status,
      });
    }

    // Combine existing + new for passingMarks ≤ maxMarks check
    const maxMarks = dto.maxMarks ?? existing.maxMarks;
    const passingMarks = dto.passingMarks ?? existing.passingMarks;
    if (passingMarks > maxMarks) {
      throw new BadRequestException({
        errorCode: 'PASSING_MARKS_EXCEEDS_MAX',
        message: `passingMarks (${passingMarks}) must not exceed maxMarks (${maxMarks})`,
      });
    }

    const parts = dto.components === undefined ? existing.components : dto.components ?? undefined;
    if ((dto.components !== undefined || dto.maxMarks !== undefined) && parts?.length) {
      const sum = parts.reduce((total, part) => total + part.fullMarks, 0);
      if (sum !== maxMarks) {
        throw new BadRequestException({
          errorCode: 'COMPONENTS_SUM_MISMATCH',
          message: `The parts add up to ${sum} marks but the full marks are ${maxMarks}.`,
        });
      }
    }
    const partsChanged = dto.components !== undefined && partsKey(parts) !== partsKey(existing.components);
    if (partsChanged && await this.hasMarks(client, context, existing)) {
      throw new ConflictException({
        errorCode: 'EXAM_COURSE_HAS_MARKS',
        message: 'This subject already has marks, so its parts cannot be changed.',
      });
    }

    const now = new Date().toISOString();
    const updateParts: string[] = [
      'updatedAt = :updatedAt',
      'updatedBy = :updatedBy',
      'version = version + :inc',
    ];
    const expressionValues: Record<string, any> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
      ':currentVersion': existing.version,
    };

    await this.alignment.check(client, existing.schoolId, dto.learningStandardIds, context, { field: 'learningStandardIds', route: 'exam-courses.update' }, existing.learningStandardIds);
    if (dto.learningStandardIds !== undefined) {
      updateParts.push('learningStandardIds = :learningStandardIds');
      expressionValues[':learningStandardIds'] = [...new Set(dto.learningStandardIds)];
    }
    const fields: Array<keyof UpdateExamCourseDto> = ['maxMarks', 'passingMarks', 'creditHours'];
    for (const f of fields) {
      const v = dto[f];
      if (v !== undefined) {
        updateParts.push(`${f} = :${f}`);
        expressionValues[`:${f}`] = v;
      }
    }
    const removeParts: string[] = [];
    if (dto.setterStaffId !== undefined) {
      await this.assertMaySetSetter(existing.schoolId, dto.setterStaffId, context);
      if (dto.setterStaffId === null) removeParts.push('setterStaffId');
      else {
        updateParts.push('setterStaffId = :setterStaffId');
        expressionValues[':setterStaffId'] = dto.setterStaffId;
      }
    }
    if (partsChanged) {
      if (parts) {
        updateParts.push('components = :components');
        expressionValues[':components'] = parts;
      } else {
        removeParts.push('components');
      }
    }
    let sittingAfter: PaperSitting | undefined;
    const sittingFields = ['sittingDate', 'startTime', 'endTime'] as const;
    if (sittingFields.some((f) => dto[f] !== undefined)) {
      const pick = (f: typeof sittingFields[number]) => (dto[f] === undefined ? existing[f] : dto[f]) ?? null;
      sittingAfter = { sittingDate: pick('sittingDate'), startTime: pick('startTime'), endTime: pick('endTime') };
      assertPaperSitting(exam, sittingAfter);
      for (const f of sittingFields) {
        const v = dto[f];
        if (v === null) removeParts.push(f);
        else if (v !== undefined) {
          updateParts.push(`${f} = :${f}`);
          expressionValues[`:${f}`] = v;
        }
      }
    }

    const updated = await this.dynamoDBClient.updateItem<ExamCourse>(
      client,
      context.tenantId,
      entityKey,
      `SET ${updateParts.join(', ')}${removeParts.length ? ` REMOVE ${removeParts.join(', ')}` : ''}`,
      expressionValues,
      'version = :currentVersion',
    );

    this.eventsService.publishExamCourseUpdated(
      context.tenantId,
      examCourseId,
      examId,
      existing.schoolId,
      Object.keys(dto),
    ).catch(err => this.logger.error('Failed to publish ExamCourseUpdated event', err));

    let warnings: ExamScheduleWarning[] = [];
    if (sittingAfter?.sittingDate) {
      const papers = await this.dynamoDBClient.queryGSI<ExamCourse & { isActive?: boolean }>(
        client, 'GSI2', `exam#${examId}`, 'course#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, 200, true,
      ).then((r) => r.items).catch(() => []);
      const course = await this.dynamoDBClient.getItem<Course>(
        client,
        context.tenantId,
        EntityKeyBuilder.course(existing.schoolId, existing.courseId),
      ).catch(() => null);
      warnings = await this.scheduleWarnings(context, exam, sittingAfter, papers, existing.examCourseId, course?.gradeLevels);
    }
    return { ...examCourseEntityToDto(updated), ...(warnings.length > 0 && { warnings }) };
  }

  // ============================================================================
  // DELETE (soft via parent Exam ownership; uses DDB delete since per-exam-course is fine to fully remove pre-publish)
  // ============================================================================

  async removeExamCourse(
    examId: string,
    examCourseId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.examCourse(examId, examCourseId);

    const existing = await this.dynamoDBClient.getItem<ExamCourse>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing || !isAtCheckedSchool(existing, schoolId, context)) {
      throw new NotFoundException(`ExamCourse ${examCourseId} not found`);
    }

    const exam = await this.dynamoDBClient.getItem<Exam>(
      client,
      context.tenantId,
      EntityKeyBuilder.exam(existing.schoolId, examId),
    );
    if (!exam) {
      throw new NotFoundException(`Parent exam ${examId} not found`);
    }
    if (isExamTombstoned(exam)) {
      throw new ConflictException({
        errorCode: 'EXAM_TOMBSTONED',
        message: `Cannot remove courses from a deleted exam (examId=${examId})`,
      });
    }
    if (!acceptsExamCourseMutations(exam.status)) {
      throw new ConflictException({
        errorCode: 'EXAM_LOCKED',
        message: `Cannot remove exam courses while exam.status=${exam.status}`,
        currentStatus: exam.status,
      });
    }

    if (await this.hasMarks(client, context, existing)) {
      throw new ConflictException({
        errorCode: 'EXAM_COURSE_HAS_MARKS',
        message: 'This subject already has marks, so it cannot be removed from the exam.',
      });
    }

    await this.dynamoDBClient.deleteItem(client, context.tenantId, entityKey);

    this.eventsService.publishExamCourseRemoved(
      context.tenantId,
      examCourseId,
      examId,
      existing.schoolId,
    ).catch(err => this.logger.error('Failed to publish ExamCourseRemoved event', err));
  }
}
