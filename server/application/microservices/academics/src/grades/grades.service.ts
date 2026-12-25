/**
 * Grades Service
 *
 * Core grade recording and calculation using the embedded assignments model.
 * Each Grade document contains an array of AssignmentGrades and computed
 * CategoryGrades, with overall numericGrade/letterGrade/gpaPoints.
 *
 * Ed-Fi Alignment: Maps to Ed-Fi Grade and StudentSectionAssociation.
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import * as serverlessExpress from '@codegenie/serverless-express';
import { assertSectionOpen, assertTermOpen } from '../common/section-state';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, encodeKey, forEachQueryPage, gsiItemKey, gsiKeyNames, queryEveryPage, queryMatches, type DynamoKey, type AcademicAuditEvent, academicFlagOn, VERSION_CONFLICT } from '@app/common-utils';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { filterByWorkScope } from '../common/services/work-scope';
import { GradingPolicyService } from './grading-policy.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { AssessmentChangeResponseDto, AssessmentRefDto, UpdateAssessmentDto } from '@aibrains/shared-types';
import {
  Grade,
  AssignmentGrade,
  AssessmentCategory,
  CategoryGrade,
  createGradeEntity,
  GradingScaleEntry,
  CategoryWeight,
} from '../common/entities/grade.entity';
import { Course, CourseSection } from '../common/entities/course.entity';
import { sectionEnrollmentKey, type SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { GradingPolicyEntity } from '../common/entities/grading-policy.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  PaginatedResult,
  RequestContext,
  GradeLetter,
} from '../common/entities/base.entity';
import { GradeResponseDto, gradeEntityToDto } from '../common/mappers/grade.mapper';
import { summarizeGradeOverview, type GradeOverviewResponse } from './grade-overview';
import { isPrePrimaryCourse, letterBandFor, numericBands, roundPercent } from '@aibrains/shared-types';
import { hasScoredAssignment } from './grading-policy-math';
import { isAtCheckedSchool } from '../common/school-boundary';

export type { GradeOverviewResponse } from './grade-overview';

export interface RecordAssignmentGradeDto {
  studentId: string;
  studentName?: string;
  schoolId: string;
  courseId: string;
  courseName?: string;
  sectionId?: string;
  termId: string;
  academicYearId: string;
  teacherId: string;
  assignment: {
    assignmentId?: string;
    assignmentName: string;
    assignmentType: AssignmentGrade['assignmentType'];
    categoryId?: string;
    assessmentCategory?: AssessmentCategory;
    dueDate?: string;
    earnedPoints?: number;
    possiblePoints: number;
    isExtraCredit?: boolean;
    isMissing?: boolean;
    isExcused?: boolean;
    comment?: string;
  };
}

export interface BulkRecordGradeDto {
  schoolId: string;
  sectionId: string;
  courseId: string;
  courseName?: string;
  termId: string;
  academicYearId: string;
  teacherId: string;
  assignment: {
    assignmentId?: string;
    assignmentName: string;
    assignmentType: AssignmentGrade['assignmentType'];
    categoryId?: string;
    assessmentCategory?: AssessmentCategory;
    dueDate?: string;
    possiblePoints: number;
    isExtraCredit?: boolean;
  };
  grades: {
    studentId: string;
    studentName?: string;
    earnedPoints?: number;
    isMissing?: boolean;
    isExcused?: boolean;
    comment?: string;
  }[];
}

// ============================================================================
// Grade Overview Cache (120s TTL, keyed by tenant, user, school, year and term)
// ============================================================================

const GRADE_OVERVIEW_CACHE_TTL_MS = 120 * 1000;

interface GradeOverviewCacheEntry {
  schoolId: string;
  data: GradeOverviewResponse;
  cachedAt: number;
  policyKey: string;
}

const gradeOverviewCache = new Map<string, GradeOverviewCacheEntry>();

function bustGradeOverviewCache(schoolId: string): void {
  for (const [key, entry] of gradeOverviewCache) {
    if (entry.schoolId === schoolId) gradeOverviewCache.delete(key);
  }
}

/** When the request reached the gateway, so a cold function does not make an earlier entry look later. */
function arrivedAt(): string {
  return new Date(serverlessExpress.getCurrentInvoke()?.event?.requestContext?.requestTimeEpoch ?? Date.now()).toISOString();
}

/** Saved by a request that arrived after this one, moments ago. The window keeps a skewed clock from blocking edits. */
function isNewer(storedAt: string | undefined, receivedAt: string): boolean {
  const ahead = Date.parse(storedAt ?? '') - Date.parse(receivedAt);
  return ahead > 0 && ahead < 60_000;
}

function gradeChanged(): ConflictException {
  return new ConflictException({ code: VERSION_CONFLICT, message: 'This grade changed while it was being saved; reload and try again' });
}

@Injectable()
export class GradesService {
  private readonly logger = new Logger(GradesService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly gradingPolicyService: GradingPolicyService,
    private readonly dataScopeService: DataScopeService,
    private readonly audit: AcademicAuditService,
  ) {}

  /**
   * Record a single assignment grade for a student.
   *
   * Finds or creates the Grade document for the student+course+term,
   * appends/updates the assignment, and recalculates.
   */
  async recordAssignmentGrade(
    dto: RecordAssignmentGradeDto,
    context: RequestContext,
    preloadedPolicy?: GradingPolicyEntity | null,
    termChecked = false,
    // Of two saves of one mark, the one that arrived later stands.
    receivedAt = arrivedAt(),
  ): Promise<GradeResponseDto> {
    this.logger.debug(
      `recordAssignmentGrade: entry, studentId=${dto.studentId}, courseId=${dto.courseId}, termId=${dto.termId}, schoolId=${dto.schoolId}, sectionId=${dto.sectionId}, assignmentId=${dto.assignment.assignmentId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.grade(dto.studentId, dto.courseId, dto.termId);

    // Validate score
    if (
      dto.assignment.earnedPoints !== undefined &&
      !dto.assignment.isExtraCredit &&
      dto.assignment.earnedPoints > dto.assignment.possiblePoints
    ) {
      throw new BadRequestException(
        `Earned points (${dto.assignment.earnedPoints}) cannot exceed possible points (${dto.assignment.possiblePoints})`,
      );
    }

    // Write authorization: verify student/section is in user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, dto.schoolId, context);
    if (!this.dataScopeService.isStudentInScope(scope, dto.studentId)) {
      throw new ForbiddenException('You do not have access to grade this student');
    }
    if (dto.sectionId && !this.dataScopeService.isSectionInScope(scope, dto.sectionId)) {
      throw new ForbiddenException('You do not have access to grade this section');
    }
    // Find existing grade document
    let grade = await this.dynamoDBClient.getItem<Grade>(
      client,
      context.tenantId,
      entityKey,
    );
    // The key names no school, so an existing grade must be at the school the caller was checked at.
    if (grade && !isAtCheckedSchool(grade, dto.schoolId, context)) {
      throw new NotFoundException('Grade not found');
    }
    // A new row must not be for another school's student: it would block that school's own mark.
    if (!grade && !(await this.dataScopeService.checkStudentInScope(scope, dto.studentId, context))) {
      throw new NotFoundException('Student not found');
    }

    if (context.sectionStaffGrant) {
      await this.assertGrantedStudents(client, context, dto.schoolId, [dto.studentId]);
      if (grade?.sectionId && grade.sectionId !== context.sectionStaffGrant) {
        throw new ForbiddenException({
          code: 'GRADE_OTHER_SECTION',
          message: 'This grade belongs to another classroom; staff on a classroom grade only its own',
          meta: { sectionId: context.sectionStaffGrant, gradeSectionId: grade.sectionId, studentId: dto.studentId },
        });
      }
    }

    const namedSection = dto.sectionId
      ? await this.assertGradeSection(client, context, dto.schoolId, dto.sectionId, dto.courseId, [dto.studentId])
      : undefined;

    // A record that names no classroom is locked by the one its grade belongs
    // to; naming another classroom never moves a mark past its own lock.
    const lockSections = [...new Set([dto.sectionId, grade?.sectionId].filter((id): id is string => !!id))];
    for (const sectionId of lockSections) {
      await assertSectionOpen(this.dynamoDBClient, context, dto.schoolId, sectionId, 'grades.record',
        sectionId === dto.sectionId ? namedSection : undefined);
      if (!termChecked) {
        await assertTermOpen(this.dynamoDBClient, context, dto.schoolId, sectionId, dto.courseId, dto.termId, 'grades.record');
      }
    }

    // Get grading policy for recalculation (use preloaded if provided)
    const policy = preloadedPolicy !== undefined
      ? preloadedPolicy
      : await this.gradingPolicyService.getDefaultPolicyEntity(dto.schoolId, context);

    const now = receivedAt;
    const assignmentId = dto.assignment.assignmentId || uuid();

    const resolvedCategory = this.resolveAssessmentCategory(
      dto.assignment.assessmentCategory,
      dto.assignment.categoryId,
      dto.assignment.assignmentType,
      policy,
    );

    const assignmentGrade: AssignmentGrade = {
      assignmentId,
      assignmentName: dto.assignment.assignmentName,
      assignmentType: dto.assignment.assignmentType,
      categoryId: dto.assignment.categoryId,
      assessmentCategory: resolvedCategory,
      dueDate: dto.assignment.dueDate,
      earnedPoints: dto.assignment.earnedPoints,
      possiblePoints: dto.assignment.possiblePoints,
      percentage:
        dto.assignment.earnedPoints !== undefined
          ? Math.round((dto.assignment.earnedPoints / dto.assignment.possiblePoints) * 10000) / 100
          : undefined,
      isExtraCredit: dto.assignment.isExtraCredit,
      isMissing: dto.assignment.isMissing,
      isExcused: dto.assignment.isExcused,
      comment: dto.assignment.comment,
      gradedBy: context.userId,
      gradedAt: now,
    };

    // Resolve courseName from section if not provided by caller
    if (!dto.courseName && dto.sectionId) {
      const sectionResult = await this.dynamoDBClient.queryGSI<CourseSection>(
        client,
        'GSI1',
        GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId),
        `SECTION#${dto.courseId}#`,
        'begins_with',
        undefined,
        undefined,
        undefined,
        1,
      );
      if (sectionResult.items.length > 0 && sectionResult.items[0].courseName) {
        dto.courseName = sectionResult.items[0].courseName;
      }
    }

    if (grade) {
      // Retry loop for optimistic locking — re-read and re-apply on conflict
      const MAX_RETRIES = 10; // a row typed quickly has several saves of one student in flight
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        // Check if finalized
        if (grade.isFinal) {
          throw new ConflictException(
            `Grade for student ${dto.studentId} in course ${dto.courseId} term ${dto.termId} is already finalized`,
          );
        }

        // Update existing — append or replace assignment
        const assignments = [...(grade.assignments || [])];
        // Check by ID first (exact match), then by name+category (semantic match for stubs)
        let existingIdx = assignments.findIndex(a => a.assignmentId === assignmentId);
        if (existingIdx < 0) {
          existingIdx = assignments.findIndex(
            a => a.assignmentName === assignmentGrade.assignmentName
              && a.categoryId === assignmentGrade.categoryId
              && a.earnedPoints === undefined // Only merge with ungraded stubs
          );
        }
        // This mark was saved again while this save was on its way: the later entry stays.
        if (existingIdx >= 0 && isNewer(assignments[existingIdx].gradedAt, now)) break;

        if (existingIdx >= 0) {
          assignments[existingIdx] = assignmentGrade;
        } else {
          assignments.push(assignmentGrade);
        }

        // Recalculate
        const calculated = this.calculateGrade(assignments, policy);

        // Build update expression — backfill names if not already set
        let updateExpr = 'SET assignments = :assignments, categoryGrades = :categoryGrades, numericGrade = :numericGrade, letterGrade = :letterGrade, gpaPoints = :gpaPoints, isPassing = :isPassing, lastCalculatedAt = :lastCalculatedAt, updatedAt = :updatedAt, updatedBy = :updatedBy, version = version + :inc';
        const exprValues: Record<string, any> = {
          ':assignments': assignments,
          ':categoryGrades': calculated.categoryGrades,
          ':numericGrade': calculated.numericGrade,
          ':letterGrade': calculated.letterGrade ?? null,
          ':gpaPoints': calculated.gpaPoints ?? null,
          ':isPassing': calculated.isPassing,
          ':lastCalculatedAt': now,
          ':updatedAt': now,
          ':updatedBy': context.userId,
          ':inc': 1,
        };

        if (dto.studentName && !grade.studentName) {
          updateExpr += ', studentName = :studentName';
          exprValues[':studentName'] = dto.studentName;
        }

        if (dto.courseName && !grade.courseName) {
          updateExpr += ', courseName = :courseName';
          exprValues[':courseName'] = dto.courseName;
        }

        // Lazy-migrate GSI2SK to include courseId if missing
        const expectedGsi2sk = `GRADE#${dto.academicYearId}#${dto.termId}#${dto.courseId}`;
        if (grade.gsi2sk !== expectedGsi2sk) {
          updateExpr += ', gsi2sk = :gsi2sk';
          exprValues[':gsi2sk'] = expectedGsi2sk;
        }

        // Optimistic locking: ensure no concurrent modification
        exprValues[':expectedVersion'] = grade.version ?? 0;

        try {
          await this.audit.update(
            client,
            context,
            entityKey,
            updateExpr,
            exprValues,
            'version = :expectedVersion',
            undefined,
            gradeRecordedEvent(dto.schoolId, entityKey, assignmentId, grade, assignmentGrade, calculated),
          );
          break; // Success — exit retry loop
        } catch (err: any) {
          if (err.name === 'ConditionalCheckFailedException' && attempt < MAX_RETRIES - 1) {
            this.logger.warn(
              `Optimistic lock conflict on grade ${entityKey}, retry ${attempt + 1}/${MAX_RETRIES}`,
            );
            // Re-read the grade and retry
            await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * (attempt + 1)));
            grade = await this.dynamoDBClient.getItem<Grade>(client, context.tenantId, entityKey, true);
            if (!grade) {
              throw new NotFoundException(`Grade document disappeared during retry`);
            }
            continue;
          }
          if (err.name === 'ConditionalCheckFailedException') throw gradeChanged();
          throw err;
        }
      }

      // Re-fetch for return
      grade = await this.dynamoDBClient.getItem<Grade>(client, context.tenantId, entityKey, true);
    } else {
      // Create new grade document
      const gradeId = uuid();
      const calculated = this.calculateGrade([assignmentGrade], policy);

      grade = createGradeEntity(
        context.tenantId,
        gradeId,
        dto.studentId,
        dto.schoolId,
        dto.courseId,
        dto.termId,
        dto.academicYearId,
        {
          sectionId: dto.sectionId,
          teacherId: dto.teacherId,
          studentName: dto.studentName,
          courseName: dto.courseName,
          numericGrade: calculated.numericGrade,
          letterGrade: calculated.letterGrade,
          gpaPoints: calculated.gpaPoints,
          categoryGrades: calculated.categoryGrades,
          assignments: [assignmentGrade],
          isFinal: false,
          isPassing: calculated.isPassing,
          lastCalculatedAt: now,
          createdAt: now,
          createdBy: context.userId,
          updatedAt: now,
          updatedBy: context.userId,
          version: 1,
        },
      );

      try {
        await this.audit.put(client, context, grade, 'attribute_not_exists(entityKey)', gradeRecordedEvent(dto.schoolId, entityKey, assignmentId, undefined, assignmentGrade, calculated));
      } catch (err) {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
        // Another save made the row first: add this mark to that row instead of replacing it.
        return this.recordAssignmentGrade(dto, context, preloadedPolicy, termChecked, receivedAt);
      }
    }

    this.logger.debug(
      `recordAssignmentGrade: completed, studentId=${dto.studentId}, courseId=${dto.courseId}, assignmentId=${assignmentId}`,
    );

    this.logger.log(
      `Assignment grade recorded: ${dto.assignment.assignmentName} for student ${dto.studentId}`,
    );

    this.eventsService.publishGradeRecorded(
      context.tenantId, dto.studentId, dto.courseId, dto.schoolId, dto.termId, assignmentId,
    ).catch(err => this.logger.error('Failed to publish GradeRecorded event', err));

    bustGradeOverviewCache(dto.schoolId);

    return gradeEntityToDto(grade!);
  }

  /**
   * ACAD-4.B01 (ACAD-REVIEW-33) — a write the section-staff grant let through
   * reaches only students with an active association to that classroom. The
   * Grade row is keyed by student, course and term, so without this a staff
   * member on one classroom could mark another classroom's student.
   */
  /**
   * #1532 — a grade names a classroom only if that classroom exists at the
   * school, teaches the grade's course, and has (or had) the student on its
   * roster. Unflagged: these are integrity checks, not policy. A student who
   * has since dropped the classroom still passes, so past marks stay editable.
   * Bulk marks check every student before any is written.
   */
  private async assertGradeSection(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    sectionId: string,
    courseId: string,
    studentIds: string[],
  ): Promise<CourseSection> {
    const section = await this.dynamoDBClient.getItem<CourseSection>(
      client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId), true,
    );
    if (!section || section.schoolId !== schoolId) {
      throw new NotFoundException({
        code: 'SECTION_NOT_FOUND',
        message: 'This classroom does not exist at this school',
        meta: { sectionId },
      });
    }
    if (section.courseId !== courseId) {
      throw new BadRequestException({
        code: 'SECTION_COURSE_MISMATCH',
        message: 'This classroom teaches another course; record the grade under its own course',
        meta: { sectionId, courseId, sectionCourseId: section.courseId ?? null },
      });
    }
    const ids = [...new Set(studentIds)];
    const memberships = await Promise.all(ids.map((id) => this.dynamoDBClient.getItem<SectionEnrollment>(
      client, context.tenantId, sectionEnrollmentKey(schoolId, sectionId, id), true,
    )));
    const missing = ids.filter((_, i) => !memberships[i]);
    if (missing.length) {
      throw new BadRequestException({
        code: 'SECTION_STUDENT_NOT_ENROLLED',
        message: missing.length === 1 ? 'This student is not on the classroom roster' : 'These students are not on the classroom roster',
        meta: { sectionId, studentIds: missing },
      });
    }
    return section;
  }

  private async assertGrantedStudents(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, studentIds: string[]): Promise<void> {
    const sectionId = context.sectionStaffGrant!;
    const rows = await this.dynamoDBClient.batchGetItems<SectionEnrollment>(
      client, [...new Set(studentIds)].map((id) => ({ tenantId: context.tenantId, entityKey: sectionEnrollmentKey(schoolId, sectionId, id) })),
    );
    const enrolled = new Set(rows.filter((r) => r.isActive !== false).map((r) => r.studentId));
    const outside = [...new Set(studentIds)].filter((id) => !enrolled.has(id));
    if (outside.length) {
      throw new ForbiddenException({
        code: 'SECTION_STUDENT_NOT_ENROLLED',
        message: 'Staff on a classroom may grade only the students enrolled in it',
        meta: { sectionId, studentIds: outside },
      });
    }
  }

  /**
   * Record grades for multiple students on one assignment (bulk)
   */
  async recordBulkGrades(
    dto: BulkRecordGradeDto,
    context: RequestContext,
  ): Promise<{ recorded: number; errors: { studentId: string; error: string }[] }> {
    this.logger.debug(
      `recordBulkGrades: entry, schoolId=${dto.schoolId}, sectionId=${dto.sectionId}, courseId=${dto.courseId}, termId=${dto.termId}, batchSize=${dto.grades.length}`,
    );
    // Write authorization: verify section and all students are in scope upfront
    const scope = await this.dataScopeService.resolveScope(context.userId, dto.schoolId, context);
    if (dto.sectionId && !this.dataScopeService.isSectionInScope(scope, dto.sectionId)) {
      throw new ForbiddenException('You do not have access to grade this section');
    }
    if (dto.sectionId) await assertSectionOpen(this.dynamoDBClient, context, dto.schoolId, dto.sectionId, 'grades.recordBulk');
    if (dto.sectionId) await assertTermOpen(this.dynamoDBClient, context, dto.schoolId, dto.sectionId, dto.courseId, dto.termId, 'grades.recordBulk');
    for (const studentGrade of dto.grades) {
      if (!this.dataScopeService.isStudentInScope(scope, studentGrade.studentId)) {
        throw new ForbiddenException(
          `You do not have access to grade student ${studentGrade.studentId}`,
        );
      }
    }
    if (context.sectionStaffGrant) {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      await this.assertGrantedStudents(client, context, dto.schoolId, dto.grades.map((g) => g.studentId));
    }
    if (dto.sectionId) {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      await this.assertGradeSection(client, context, dto.schoolId, dto.sectionId, dto.courseId, dto.grades.map((g) => g.studentId));
    }

    let recorded = 0;
    const errors: { studentId: string; error: string }[] = [];

    // Fetch grading policy once for all students (Ticket 2.7 optimization)
    const policy = await this.gradingPolicyService.getDefaultPolicyEntity(dto.schoolId, context);

    // Use a shared assignmentId so the same assignment column is created across all students
    const sharedAssignmentId = dto.assignment.assignmentId || uuid();

    for (const studentGrade of dto.grades) {
      try {
        await this.recordAssignmentGrade(
          {
            studentId: studentGrade.studentId,
            studentName: studentGrade.studentName,
            schoolId: dto.schoolId,
            courseId: dto.courseId,
            courseName: dto.courseName,
            sectionId: dto.sectionId,
            termId: dto.termId,
            academicYearId: dto.academicYearId,
            teacherId: dto.teacherId,
            assignment: {
              assignmentId: sharedAssignmentId,
              assignmentName: dto.assignment.assignmentName,
              assignmentType: dto.assignment.assignmentType,
              categoryId: dto.assignment.categoryId,
              assessmentCategory: dto.assignment.assessmentCategory,
              dueDate: dto.assignment.dueDate,
              possiblePoints: dto.assignment.possiblePoints,
              earnedPoints: studentGrade.earnedPoints,
              isExtraCredit: dto.assignment.isExtraCredit,
              isMissing: studentGrade.isMissing,
              isExcused: studentGrade.isExcused,
              comment: studentGrade.comment,
            },
          },
          context,
          policy,
          !!dto.sectionId,
        );
        recorded++;
      } catch (err: any) {
        errors.push({ studentId: studentGrade.studentId, error: err.message });
      }
    }

    this.logger.debug(
      `recordBulkGrades: completed, batchSize=${dto.grades.length}, recorded=${recorded}, errors=${errors.length}`,
    );

    this.logger.log(
      `Bulk grade recorded: ${recorded}/${dto.grades.length} for assignment ${dto.assignment.assignmentName}`,
    );

    this.eventsService.publishGradeBulkRecorded(
      context.tenantId, dto.schoolId, dto.courseId, dto.sectionId, dto.termId, recorded,
    ).catch(err => this.logger.error('Failed to publish GradeBulkRecorded event', err));

    bustGradeOverviewCache(dto.schoolId);

    return { recorded, errors };
  }

  /**
   * Get a grade document
   */
  async getGrade(
    studentId: string,
    courseId: string,
    termId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<GradeResponseDto> {
    this.logger.debug(
      `getGrade: entry, studentId=${studentId}, courseId=${courseId}, termId=${termId}, schoolId=${schoolId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const grade = await this.dynamoDBClient.getItem<Grade>(
      client,
      context.tenantId,
      EntityKeyBuilder.grade(studentId, courseId, termId),
    );

    if (!grade) {
      throw new NotFoundException(
        `Grade for student ${studentId}, course ${courseId}, term ${termId} not found`,
      );
    }

    // Row-level security: verify student is in user's data scope
    const resolvedSchoolId = schoolId || grade.schoolId;
    const otherSchool = !!(schoolId && grade.schoolId && grade.schoolId !== schoolId);
    if ((!resolvedSchoolId || otherSchool) && context.role !== 'TenantAdmin') {
      throw new NotFoundException(
        `Grade for student ${studentId}, course ${courseId}, term ${termId} not found`,
      );
    }
    if (resolvedSchoolId) {
      const scope = await this.dataScopeService.resolveScope(context.userId, resolvedSchoolId, context);
      if (
        !(await this.dataScopeService.checkStudentInScope(scope, studentId, context)) ||
        (scope.type === 'student' && !grade.isFinal)
      ) {
        throw new NotFoundException(
          `Grade for student ${studentId}, course ${courseId}, term ${termId} not found`,
        );
      }
    }

    this.logger.debug(
      `getGrade: found, studentId=${studentId}, courseId=${courseId}, termId=${termId}, assignmentCount=${grade.assignments?.length ?? 0}`,
    );

    return gradeEntityToDto(grade);
  }

  /**
   * Get all grades for a section, optionally filtered by term (teacher view)
   */
  async getSectionGrades(
    sectionId: string,
    schoolId: string,
    context: RequestContext,
    termId?: string,
  ): Promise<GradeResponseDto[]> {
    const result = await this.listSectionGrades(sectionId, schoolId, context, termId);
    return result.items;
  }

  async listSectionGrades(
    sectionId: string,
    schoolId: string,
    context: RequestContext,
    termId?: string,
    pagination?: { limit: number; cursor?: string },
  ): Promise<PaginatedResult<GradeResponseDto>> {
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      return { items: [], hasMore: false };
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const partition = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const read = async (startKey: DynamoKey | undefined, limit: number) => {
      const result = await this.dynamoDBClient.queryGSI<Grade>(
        client, 'GSI1', partition, 'GRADE#', 'begins_with',
        termId ? 'sectionId = :section AND termId = :term' : 'sectionId = :section',
        termId ? { ':section': sectionId, ':term': termId } : { ':section': sectionId },
        undefined, limit, true, startKey,
      );
      return { items: result.items, lastEvaluatedKey: decodeKey(result.lastEvaluatedKey) };
    };

    let grades: Grade[];
    let metadata: Omit<PaginatedResult<GradeResponseDto>, 'items'> = { hasMore: false };
    if (pagination) {
      const filters = { sectionId, termId: termId ?? '' };
      const key = decodeKey(pagination.cursor, {
        keys: [...gsiKeyNames('GSI1'), 'sectionId', 'termId'],
        expected: { tenantId: context.tenantId, gsi1pk: partition, ...filters },
      });
      const page = await queryMatches<Grade>({
        read,
        keyOf: grade => gsiItemKey('GSI1', grade),
        startKey: key && gsiItemKey('GSI1', key),
        limit: pagination.limit,
      });
      grades = page.items;
      metadata = {
        hasMore: page.hasMore,
        partial: page.partial,
        lastEvaluatedKey: encodeKey(page.lastEvaluatedKey && { ...page.lastEvaluatedKey, ...filters }),
      };
    } else {
      grades = await queryEveryPage(read);
    }
    const dtos = grades.map(gradeEntityToDto);

    // Backfill null letterGrade/gpaPoints from numericGrade for stale data
    // (matches the same logic in getStudentGrades)
    if (dtos.some(d => d.numericGrade != null && d.letterGrade == null)) {
      const policy = await this.gradingPolicyService.getDefaultPolicyEntity(schoolId, context);
      if (policy?.letterGrades?.length) {
        for (const dto of dtos) {
          if (dto.numericGrade != null && dto.letterGrade == null) {
            dto.letterGrade = this.lookupLetterGrade(dto.numericGrade, policy.letterGrades);
            dto.gpaPoints = this.lookupGpaPoints(dto.numericGrade, policy.letterGrades);
          }
        }
      }
    }

    this.logger.debug(
      `getSectionGrades: resultCount=${dtos.length}, sectionId=${sectionId}, schoolId=${schoolId}`,
    );

    return { items: dtos, ...metadata };
  }

  /**
   * Get all grades for a student in an academic year (report card / GPA)
   */
  /** A caller reads a student's grades at a named school where the student is in their scope; a tenant admin may name none. */
  async canReadStudentGrades(studentId: string, context: RequestContext, schoolId?: string): Promise<boolean> {
    if (!schoolId) return context.role === 'TenantAdmin';
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    return this.dataScopeService.checkStudentInScope(scope, studentId, context);
  }

  async getStudentGrades(
    studentId: string,
    academicYearId: string,
    context: RequestContext,
    termId?: string,
    schoolId?: string,
  ): Promise<GradeResponseDto[]> {
    this.logger.debug(
      `getStudentGrades: entry, studentId=${studentId}, academicYearId=${academicYearId}, termId=${termId}, schoolId=${schoolId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const skPrefix = termId
      ? `GRADE#${academicYearId}#${termId}#`
      : `GRADE#${academicYearId}#`;

    const allRows = await queryEveryPage<Grade>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<Grade>(
        client, 'GSI2', studentId, skPrefix, 'begins_with',
        'tenantId = :tenantId', { ':tenantId': context.tenantId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });

    // Row-level security: verify student is in user's data scope
    if (!(await this.canReadStudentGrades(studentId, context, schoolId))) {
      return []; // Out of scope — return empty for graceful degradation
    }

    const atSchool = context.role === 'TenantAdmin' && !schoolId ? allRows : allRows.filter((g) => g.schoolId === schoolId);
    // A parent or student sees marks and teacher comments only once the mark is final.
    const family = !!schoolId && (await this.dataScopeService.resolveScope(context.userId, schoolId, context)).type === 'student';
    const rows = family ? atSchool.filter((g) => g.isFinal) : atSchool;
    const dtos = rows.map(gradeEntityToDto);

    // Backfill null letterGrade/gpaPoints from numericGrade for stale data, by each row's own school policy
    const policies = new Map<string, Promise<Awaited<ReturnType<GradingPolicyService['getDefaultPolicyEntity']>>>>();
    for (const [i, dto] of dtos.entries()) {
      const rowSchool = rows[i].schoolId;
      if (dto.numericGrade == null || dto.letterGrade != null || !rowSchool) continue;
      if (!policies.has(rowSchool)) policies.set(rowSchool, this.gradingPolicyService.getDefaultPolicyEntity(rowSchool, context));
      const policy = await policies.get(rowSchool);
      if (policy?.letterGrades?.length) {
        dto.letterGrade = this.lookupLetterGrade(dto.numericGrade, policy.letterGrades);
        dto.gpaPoints = this.lookupGpaPoints(dto.numericGrade, policy.letterGrades);
      }
    }

    this.logger.debug(
      `getStudentGrades: resultCount=${dtos.length}, studentId=${studentId}, academicYearId=${academicYearId}`,
    );

    return dtos;
  }

  /**
   * Finalize a grade (prevent further changes)
   */
  async finalizeGrade(
    studentId: string,
    courseId: string,
    termId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<GradeResponseDto> {
    this.logger.debug(
      `finalizeGrade: entry, studentId=${studentId}, courseId=${courseId}, termId=${termId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.grade(studentId, courseId, termId);

    const grade = await this.dynamoDBClient.getItem<Grade>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!grade) {
      throw new NotFoundException(
        `Grade for student ${studentId}, course ${courseId}, term ${termId} not found`,
      );
    }

    // Write authorization: the permission was checked at the request's school,
    // so the grade must belong to that school and its student be in scope there.
    const gradeSchoolId = grade.schoolId || schoolId;
    if (context.role !== 'TenantAdmin' && (!schoolId || gradeSchoolId !== schoolId)) {
      throw new ForbiddenException('You do not have access to finalize this grade');
    }
    if (gradeSchoolId) {
      const scope = await this.dataScopeService.resolveScope(context.userId, gradeSchoolId, context);
      const inScope = grade.schoolId
        ? this.dataScopeService.isStudentInScope(scope, studentId)
        : await this.dataScopeService.checkStudentInScope(scope, studentId, context);
      if (!inScope) {
        throw new ForbiddenException('You do not have access to finalize this grade');
      }
    }

    if (grade.isFinal) {
      throw new ConflictException('Grade is already finalized');
    }
    if (grade.schoolId && grade.sectionId) {
      await assertSectionOpen(this.dynamoDBClient, context, grade.schoolId, grade.sectionId, 'grades.finalize');
    }

    const now = new Date().toISOString();

    // Finalising publishes the marks as they were read, never marks changed since.
    const unchanged = grade.version === undefined ? 'attribute_not_exists(version)' : 'version = :expectedVersion';
    const updated = await this.audit.update<Grade>(
      client,
      context,
      entityKey,
      'SET isFinal = :isFinal, publishedAt = :publishedAt, updatedAt = :updatedAt, updatedBy = :updatedBy, version = version + :inc',
      {
        ':isFinal': true,
        ':publishedAt': now,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
        ...(grade.version !== undefined && { ':expectedVersion': grade.version }),
      },
      unchanged,
      undefined,
      {
        schoolId: grade.schoolId,
        action: 'GRADE_FINALIZED',
        target: { type: 'Grade', id: entityKey },
        before: { isFinal: false },
        after: { isFinal: true, publishedAt: now, numericGrade: grade.numericGrade ?? null, letterGrade: grade.letterGrade ?? null },
      },
    ).catch((err: unknown) => {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') throw gradeChanged();
      throw err;
    });

    this.logger.log(`Grade finalized: student ${studentId}, course ${courseId}, term ${termId}`);

    this.eventsService.publishGradeFinalized(
      context.tenantId, studentId, courseId, grade.schoolId, termId, grade.numericGrade, grade.letterGrade,
    ).catch(err => this.logger.error('Failed to publish GradeFinalized event', err));

    if (grade.schoolId) bustGradeOverviewCache(grade.schoolId);

    return gradeEntityToDto(updated);
  }

  /**
   * Bulk-finalize all grades for a section in a term.
   * Returns counts for finalized, already-finalized, and errored records.
   */
  async bulkFinalizeGrades(
    sectionId: string,
    termId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<{
    finalized: number;
    alreadyFinalized: number;
    errors: Array<{ studentId: string; courseId: string; error: string }>;
  }> {
    this.logger.debug(
      `bulkFinalizeGrades: entry, sectionId=${sectionId}, termId=${termId}, schoolId=${schoolId}`,
    );
    // Write authorization: verify section is in user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException('You do not have access to finalize grades for this section');
    }
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'grades.finalizeBulk');

    const grades = await this.getSectionGrades(sectionId, schoolId, context, termId);

    let finalized = 0;
    let alreadyFinalized = 0;
    const errors: Array<{ studentId: string; courseId: string; error: string }> = [];

    for (const grade of grades) {
      if (grade.isFinal) {
        alreadyFinalized++;
        continue;
      }

      try {
        await this.finalizeGrade(grade.studentId, grade.courseId, grade.termId, context, schoolId);
        finalized++;
      } catch (err: any) {
        errors.push({
          studentId: grade.studentId,
          courseId: grade.courseId,
          error: err.message,
        });
      }
    }

    this.logger.debug(
      `bulkFinalizeGrades: completed, batchSize=${grades.length}, finalized=${finalized}, alreadyFinalized=${alreadyFinalized}, errors=${errors.length}`,
    );

    this.logger.log(
      `Bulk finalize: ${finalized} finalized, ${alreadyFinalized} already final, ${errors.length} errors for section ${sectionId}`,
    );

    this.eventsService.publishGradeBulkFinalized(
      context.tenantId, sectionId, schoolId, termId, finalized, alreadyFinalized, errors.length,
    ).catch(err => this.logger.error('Failed to publish GradeBulkFinalized event', err));

    bustGradeOverviewCache(schoolId);

    return { finalized, alreadyFinalized, errors };
  }

  /**
   * ACAD-4.B04 (#1252.4): reopen a classroom's finalized grades for a term.
   * Reads every grade of the classroom in the term (all pages, as finalize
   * does) and clears `isFinal` on each finalized one, with its academic audit
   * row in the same transaction (ADR-07). A grade changed since it was read
   * is reported in `errors` and left as it is. Lifts the 4.B07 term lock.
   */
  async bulkUnfinalizeGrades(
    sectionId: string,
    termId: string,
    schoolId: string,
    context: RequestContext,
    reason?: string,
  ): Promise<{ unfinalized: number; notFinal: number; errors: Array<{ studentId: string; courseId: string; error: string }> }> {
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException('You do not have access to reopen grades for this section');
    }
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'grades.unfinalizeBulk');

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const grades = await this.sectionTermGrades(client, context.tenantId, schoolId, sectionId, termId);
    const table = this.dynamoDBClient.getTableName();
    let unfinalized = 0;
    let notFinal = 0;
    const errors: Array<{ studentId: string; courseId: string; error: string }> = [];

    for (const grade of grades) {
      if (!grade.isFinal) {
        notFinal++;
        continue;
      }
      const entityKey = EntityKeyBuilder.grade(grade.studentId, grade.courseId, grade.termId);
      const now = new Date().toISOString();
      try {
        await this.audit.commit(client, context, [{
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey },
            UpdateExpression: 'SET isFinal = :false, updatedAt = :now, updatedBy = :by, version = if_not_exists(version, :zero) + :one REMOVE publishedAt',
            ConditionExpression: grade.version === undefined ? 'isFinal = :true AND attribute_not_exists(version)' : 'isFinal = :true AND version = :version',
            ExpressionAttributeValues: {
              ':false': false, ':true': true, ':now': now, ':by': context.userId, ':zero': 0, ':one': 1,
              ...(grade.version !== undefined && { ':version': grade.version }),
            },
          },
        }], [{
          schoolId,
          action: 'GRADE_UNFINALIZED',
          target: { type: 'Grade', id: entityKey },
          before: { isFinal: true, ...(grade.publishedAt && { publishedAt: grade.publishedAt }) },
          after: { isFinal: false },
          ...(reason && { reason }),
        }]);
        unfinalized++;
      } catch (err) {
        const cancelled = err as { name?: string; message?: string };
        errors.push({
          studentId: grade.studentId,
          courseId: grade.courseId,
          error: cancelled.name === 'TransactionCanceledException' ? 'The grade changed since it was read; retry.' : cancelled.message ?? 'Unfinalize failed',
        });
      }
    }

    this.logger.log(`Bulk unfinalize: ${unfinalized} reopened, ${notFinal} not final, ${errors.length} errors for section ${sectionId} term ${termId}`);
    bustGradeOverviewCache(schoolId);
    return { unfinalized, notFinal, errors };
  }

  /**
   * ACAD-4.B03 (#1252.3): rename an assessment, or change its points or due
   * date, on every grade in the classroom term that holds it; each grade is
   * recalculated and written with its audit row in one transaction (ADR-07).
   */
  updateAssessment(assignmentId: string, dto: UpdateAssessmentDto, context: RequestContext): Promise<AssessmentChangeResponseDto> {
    return this.changeAssessment(assignmentId, dto, context, 'grades.updateAssessment', (entry) => {
      if (dto.possiblePoints !== undefined && !entry.isExtraCredit && entry.earnedPoints !== undefined && entry.earnedPoints > dto.possiblePoints) {
        return { refused: 'below' as const };
      }
      const possiblePoints = dto.possiblePoints ?? entry.possiblePoints;
      const next: AssignmentGrade = {
        ...entry,
        possiblePoints,
        percentage: entry.earnedPoints !== undefined ? Math.round((entry.earnedPoints / possiblePoints) * 10000) / 100 : undefined,
      };
      if (dto.assignmentName !== undefined) next.assignmentName = dto.assignmentName;
      if (dto.dueDate === null) delete next.dueDate;
      else if (dto.dueDate !== undefined) next.dueDate = dto.dueDate;
      return { entry: next };
    });
  }

  /** ACAD-4.B03 (#1252.3): delete an assessment and its marks from every grade in the classroom term. */
  deleteAssessment(assignmentId: string, ref: AssessmentRefDto, context: RequestContext): Promise<AssessmentChangeResponseDto> {
    return this.changeAssessment(assignmentId, ref, context, 'grades.deleteAssessment', () => ({ entry: null }));
  }

  private async changeAssessment(
    assignmentId: string,
    ref: AssessmentRefDto,
    context: RequestContext,
    route: 'grades.updateAssessment' | 'grades.deleteAssessment',
    change: (entry: AssignmentGrade) => { entry: AssignmentGrade | null } | { refused: 'below' },
  ): Promise<AssessmentChangeResponseDto> {
    const { schoolId, sectionId, courseId, termId } = ref;
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException('You do not have access to grade this section');
    }
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, route);
    await assertTermOpen(this.dynamoDBClient, context, schoolId, sectionId, courseId, termId, route);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const holding = (await this.sectionTermGrades(client, context.tenantId, schoolId, sectionId, termId))
      .filter((g) => g.courseId === courseId && g.assignments?.some((a) => a.assignmentId === assignmentId));
    if (holding.length === 0) {
      throw new NotFoundException({ code: 'ASSESSMENT_NOT_FOUND', message: 'No grade in this classroom term holds the assessment.', meta: { assignmentId } });
    }
    const final = holding.filter((g) => g.isFinal).map((g) => g.studentId);
    if (final.length) {
      throw new ConflictException({ code: 'GRADE_FINALIZED', message: 'Some grades holding the assessment are finalized; reopen the term first.', meta: { assignmentId, studentIds: final } });
    }
    const plans = holding.map((grade) => {
      const index = grade.assignments.findIndex((a) => a.assignmentId === assignmentId);
      return { grade, index, result: change(grade.assignments[index]) };
    });
    const below = plans.filter((p) => 'refused' in p.result).map((p) => p.grade.studentId);
    if (below.length) {
      throw new BadRequestException({ code: 'ASSESSMENT_POINTS_BELOW_MARK', message: 'Some saved marks are higher than the new points.', meta: { assignmentId, studentIds: below } });
    }

    const policy = await this.gradingPolicyService.getDefaultPolicyEntity(schoolId, context);
    const table = this.dynamoDBClient.getTableName();
    const action = route === 'grades.deleteAssessment' ? 'ASSESSMENT_DELETED' : 'ASSESSMENT_UPDATED';
    let changed = 0;
    const errors: AssessmentChangeResponseDto['errors'] = [];
    for (const { grade, index, result } of plans) {
      const next = (result as { entry: AssignmentGrade | null }).entry;
      const before = grade.assignments[index];
      const assignments = next ? grade.assignments.map((a, i) => (i === index ? next : a)) : grade.assignments.filter((_, i) => i !== index);
      const calculated = this.calculateGrade(assignments, policy);
      const now = new Date().toISOString();
      const entityKey = EntityKeyBuilder.grade(grade.studentId, grade.courseId, grade.termId);
      try {
        await this.audit.commit(client, context, [{
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey },
            UpdateExpression: 'SET assignments = :assignments, categoryGrades = :categoryGrades, numericGrade = :numericGrade, '
              + 'letterGrade = :letterGrade, gpaPoints = :gpaPoints, isPassing = :isPassing, lastCalculatedAt = :now, '
              + 'updatedAt = :now, updatedBy = :by, version = if_not_exists(version, :zero) + :one',
            ConditionExpression: `(attribute_not_exists(isFinal) OR isFinal = :false) AND ${grade.version === undefined ? 'attribute_not_exists(version)' : 'version = :version'}`,
            ExpressionAttributeValues: {
              ':assignments': assignments, ':categoryGrades': calculated.categoryGrades, ':numericGrade': calculated.numericGrade,
              ':letterGrade': calculated.letterGrade ?? null, ':gpaPoints': calculated.gpaPoints ?? null, ':isPassing': calculated.isPassing,
              ':now': now, ':by': context.userId, ':zero': 0, ':one': 1, ':false': false,
              ...(grade.version !== undefined && { ':version': grade.version }),
            },
          },
        }], [{
          schoolId,
          action,
          target: { type: 'GradebookEntry', id: `${entityKey}#${assignmentId}` },
          before: {
            assignmentName: before.assignmentName, possiblePoints: before.possiblePoints, dueDate: before.dueDate ?? null,
            ...(!next && { earnedPoints: before.earnedPoints ?? null }), numericGrade: grade.numericGrade,
          },
          after: next
            ? { assignmentName: next.assignmentName, possiblePoints: next.possiblePoints, dueDate: next.dueDate ?? null, numericGrade: calculated.numericGrade }
            : { numericGrade: calculated.numericGrade },
        }]);
        changed++;
      } catch (err) {
        const failed = err as { name?: string; message?: string };
        errors.push({
          studentId: grade.studentId,
          error: failed.name === 'TransactionCanceledException' ? 'The grade changed since it was read; retry.' : failed.message ?? 'Change failed',
        });
      }
    }
    this.logger.log(`${action}: assignmentId=${assignmentId} sectionId=${sectionId} termId=${termId} changed=${changed} errors=${errors.length}`);
    bustGradeOverviewCache(schoolId);
    return { assignmentId, changed, errors };
  }

  /** Every stored grade of a classroom in a term, all pages. */
  private sectionTermGrades(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, sectionId: string, termId: string): Promise<Grade[]> {
    return queryEveryPage<Grade>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<Grade>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), 'GRADE#', 'begins_with',
        'sectionId = :section AND termId = :term', { ':section': sectionId, ':term': termId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  // ============================================
  // Grade Overview (School-wide Aggregation)
  // ============================================

  /** Aggregate all eligible grades for the school year or one grading period. */
  async getGradeOverview(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
    termId?: string,
  ): Promise<GradeOverviewResponse> {
    const policy = await this.gradingPolicyService.getEffectiveGradeScale(schoolId, context);
    // POL-A3 recommended default (pre-primary not judged), off until the owner signs it.
    const judgePrePrimary = !(await academicFlagOn('acadPrePrimaryUnjudged', context.tenantId));
    const policyKey = JSON.stringify([policy.minimumPassingGrade, policy.roundingRule, policy.letterGrades, judgePrePrimary]);
    const cacheKey = JSON.stringify([context.tenantId, context.userId, schoolId, academicYearId, termId]);
    const cached = gradeOverviewCache.get(cacheKey);
    if (cached?.policyKey === policyKey && Date.now() - cached.cachedAt < GRADE_OVERVIEW_CACHE_TTL_MS) {
      return cached.data;
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const partition = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const yearFilter = 'academicYearId = :yearId';
    const values = termId ? { ':yearId': academicYearId, ':termId': termId } : { ':yearId': academicYearId };

    const grades = await queryEveryPage<Grade>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<Grade>(
        client, 'GSI1', partition, 'GRADE#', 'begins_with',
        termId ? yearFilter + ' AND termId = :termId' : yearFilter,
        values, undefined, limit, true, startKey,
      );
      return {
        items: filterByWorkScope(this.dataScopeService, scope, page.items, context.userId)
          .filter((g) => scope.type !== 'student' || g.isFinal),
        lastEvaluatedKey: decodeKey(page.lastEvaluatedKey),
      };
    });

    // A section without a term spans the academic year, including this term.
    const sections = await queryEveryPage<CourseSection>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', partition, 'SECTION#', 'begins_with',
        termId ? yearFilter + ' AND (termId = :termId OR attribute_not_exists(termId))' : yearFilter,
        values, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });

    const unjudged = new Set<string>();
    if (!judgePrePrimary) {
      await forEachQueryPage<Course>(async (startKey, limit) => {
        const page = await this.dynamoDBClient.queryGSI<Course>(
          client, 'GSI1', partition, 'COURSE#', 'begins_with', undefined, undefined, undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      }, courses => {
        for (const course of courses) if (isPrePrimaryCourse(course.gradeLevels)) unjudged.add(course.courseId);
      });
    }

    const overview = summarizeGradeOverview(grades, sections, policy, unjudged);
    gradeOverviewCache.set(cacheKey, { schoolId, data: overview, cachedAt: Date.now(), policyKey });

    this.logger.debug(
      `getGradeOverview: completed, schoolId=${schoolId}, totalStudentsGraded=${overview.totalStudentsGraded}, courseCount=${overview.coursePerformance.length}, atRiskCount=${overview.atRiskCount}`,
    );

    return overview;
  }

  // ============================================
  // Grade Calculation Engine
  // ============================================

  /**
   * Calculate overall grade from assignments using grading policy.
   *
   * Steps:
   * 1. Group assignments by categoryId
   * 2. Calculate category averages (handle drops, extra credit, excused)
   * 3. Apply category weights → overall numericGrade
   * 4. Map numeric → letterGrade + gpaPoints via grading scale
   */
  calculateGrade(
    assignments: AssignmentGrade[],
    policy: GradingPolicyEntity | null,
  ): {
    numericGrade: number | null;
    letterGrade: GradeLetter | undefined;
    gpaPoints: number | undefined;
    isPassing: boolean | null;
    categoryGrades: CategoryGrade[];
  } {
    // Filter to gradable assignments (not excused)
    const gradable = assignments.filter(a => !a.isExcused);

    // #1795: nothing scored is no grade (null), never 0% and never a fail.
    if (gradable.length === 0) {
      return {
        numericGrade: null,
        letterGrade: undefined,
        gpaPoints: undefined,
        isPassing: null,
        categoryGrades: [],
      };
    }

    // If no assignments have actual scores (all stubs), return without calculating
    const hasScored = gradable.some(hasScoredAssignment);
    if (!hasScored) {
      return {
        numericGrade: null,
        letterGrade: undefined,
        gpaPoints: undefined,
        isPassing: null,
        categoryGrades: [],
      };
    }

    // If no policy, use simple average
    if (!policy || !policy.categoryWeights?.length) {
      return this.calculateSimpleAverage(gradable, policy);
    }

    return this.calculateWeightedGrade(gradable, policy);
  }

  private calculateSimpleAverage(
    assignments: AssignmentGrade[],
    policy: GradingPolicyEntity | null,
  ): {
    numericGrade: number | null;
    letterGrade: GradeLetter | undefined;
    gpaPoints: number | undefined;
    isPassing: boolean | null;
    categoryGrades: CategoryGrade[];
  } {
    let totalEarned = 0;
    let totalPossible = 0;

    for (const a of assignments) {
      if (a.isMissing) {
        totalPossible += a.possiblePoints;
        continue;
      }
      if (a.earnedPoints !== undefined) {
        if (a.isExtraCredit) {
          totalEarned += a.earnedPoints;
        } else {
          totalEarned += a.earnedPoints;
          totalPossible += a.possiblePoints;
        }
      }
    }

    const numericGrade = totalPossible > 0
      ? roundPercent((totalEarned / totalPossible) * 100, policy?.roundingRule)
      : null;
    if (numericGrade === null) return { numericGrade, letterGrade: undefined, gpaPoints: undefined, isPassing: null, categoryGrades: [] };

    const letterGrade = policy ? this.lookupLetterGrade(numericGrade, policy.letterGrades) : undefined;
    const gpaPoints = policy ? this.lookupGpaPoints(numericGrade, policy.letterGrades) : undefined;

    return {
      numericGrade,
      letterGrade,
      gpaPoints,
      // #1795: without the school's pass mark the grade is not judged — never a US-style 60.
      isPassing: passedAgainst(numericGrade, policy),
      categoryGrades: [],
    };
  }

  private calculateWeightedGrade(
    assignments: AssignmentGrade[],
    policy: GradingPolicyEntity,
  ): {
    numericGrade: number | null;
    letterGrade: GradeLetter | undefined;
    gpaPoints: number | undefined;
    isPassing: boolean | null;
    categoryGrades: CategoryGrade[];
  } {
    // Group by category
    const byCategory = new Map<string, AssignmentGrade[]>();
    for (const a of assignments) {
      const catId = a.categoryId || 'uncategorized';
      if (!byCategory.has(catId)) {
        byCategory.set(catId, []);
      }
      byCategory.get(catId)!.push(a);
    }

    const categoryGrades: CategoryGrade[] = [];
    let weightedSum = 0;
    let totalWeight = 0;

    for (const cw of policy.categoryWeights) {
      const categoryAssignments = byCategory.get(cw.categoryId) || [];
      if (categoryAssignments.length === 0) continue;

      // Apply drop lowest
      let effectiveAssignments = [...categoryAssignments];
      const dropRule = policy.dropLowestScores?.find(d => d.categoryId === cw.categoryId);
      if (dropRule && dropRule.count > 0) {
        effectiveAssignments = this.dropLowest(effectiveAssignments, dropRule.count);
      }

      // Check if this category has any scored or missing assignments
      // (stubs with earnedPoints === undefined are ungraded placeholders)
      const hasScoredAssignments = effectiveAssignments.some(
        a => a.earnedPoints !== undefined || a.isMissing,
      );

      if (!hasScoredAssignments) {
        // All assignments are ungraded stubs — include in categoryGrades for
        // display but do NOT add to weightedSum/totalWeight so the normalization
        // at the end correctly handles partial weights.
        categoryGrades.push({
          categoryId: cw.categoryId,
          categoryName: cw.categoryName,
          weight: cw.weight,
          earnedPoints: 0,
          possiblePoints: 0,
          percentage: 0,
          letterGrade: undefined,
        });
        continue;
      }

      let earned = 0;
      let possible = 0;

      for (const a of effectiveAssignments) {
        if (a.isMissing) {
          // Missing work: penalizes the student (adds to denominator)
          possible += a.possiblePoints;
          continue;
        }
        if (a.earnedPoints === undefined) {
          // Ungraded stub: skip entirely — don't inflate the denominator
          continue;
        }
        // Scored assignment
        if (a.isExtraCredit) {
          earned += a.earnedPoints;
        } else {
          earned += a.earnedPoints;
          possible += a.possiblePoints;
        }
      }

      const percentage = possible > 0
        ? roundPercent((earned / possible) * 100, policy.roundingRule)
        : 0;

      categoryGrades.push({
        categoryId: cw.categoryId,
        categoryName: cw.categoryName,
        weight: cw.weight,
        earnedPoints: earned,
        possiblePoints: possible,
        percentage,
        letterGrade: this.lookupLetterGrade(percentage, policy.letterGrades),
      });

      weightedSum += percentage * (cw.weight / 100);
      totalWeight += cw.weight;
    }

    // Handle uncategorized assignments — include as proportional extra category
    const uncategorized = byCategory.get('uncategorized');
    if (uncategorized && uncategorized.length > 0) {
      let ucEarned = 0;
      let ucPossible = 0;
      for (const a of uncategorized) {
        if (a.isMissing) {
          ucPossible += a.possiblePoints;
          continue;
        }
        if (a.earnedPoints !== undefined) {
          if (a.isExtraCredit) {
            ucEarned += a.earnedPoints;
          } else {
            ucEarned += a.earnedPoints;
            ucPossible += a.possiblePoints;
          }
        }
      }
      if (ucPossible > 0) {
        const ucPct = roundPercent((ucEarned / ucPossible) * 100, policy.roundingRule);
        const remainingWeight = 100 - totalWeight;
        if (remainingWeight > 0) {
          weightedSum += ucPct * (remainingWeight / 100);
          totalWeight += remainingWeight;
        }
      }
    }

    // Normalize if not all categories have assignments
    const numericGrade = totalWeight > 0
      ? roundPercent((weightedSum / (totalWeight / 100)), policy.roundingRule)
      : null;
    if (numericGrade === null) return { numericGrade, letterGrade: undefined, gpaPoints: undefined, isPassing: null, categoryGrades };

    const letterGrade = this.lookupLetterGrade(numericGrade, policy.letterGrades);
    const gpaPoints = this.lookupGpaPoints(numericGrade, policy.letterGrades);

    return {
      numericGrade,
      letterGrade,
      gpaPoints,
      isPassing: passedAgainst(numericGrade, policy),
      categoryGrades,
    };
  }

  private dropLowest(assignments: AssignmentGrade[], count: number): AssignmentGrade[] {
    if (assignments.length <= count) return assignments;

    // Sort by percentage (lowest first), mark lowest as dropped
    const withPercentage = assignments
      .filter(a => a.earnedPoints !== undefined && !a.isMissing && !a.isExtraCredit)
      .map(a => ({
        assignment: a,
        pct: (a.earnedPoints! / a.possiblePoints) * 100,
      }))
      .sort((a, b) => a.pct - b.pct);

    const droppedIds = new Set(
      withPercentage.slice(0, count).map(w => w.assignment.assignmentId),
    );

    return assignments.map(a => ({
      ...a,
      isDropped: droppedIds.has(a.assignmentId),
    })).filter(a => !a.isDropped);
  }

  private lookupLetterGrade(numericGrade: number, scale: GradingScaleEntry[]): GradeLetter | undefined {
    return this.lookupNumericBand(numericGrade, scale)?.letter;
  }

  private lookupGpaPoints(numericGrade: number, scale: GradingScaleEntry[]): number | undefined {
    return this.lookupNumericBand(numericGrade, scale)?.gpaPoints;
  }

  private lookupNumericBand(numericGrade: number, scale: GradingScaleEntry[]): GradingScaleEntry | undefined {
    // Below every floor (a negative adjustment) still earns the lowest band.
    return letterBandFor(numericGrade, { letterGrades: scale ?? [] }) ?? numericBands(scale).at(-1);
  }

  /**
   * Resolve the assessment category (formative/summative) for an assignment.
   *
   * Priority: explicit value > policy category default > heuristic from type name.
   */
  private resolveAssessmentCategory(
    explicit: AssessmentCategory | undefined,
    categoryId: string | undefined,
    assignmentType: string,
    policy: GradingPolicyEntity | null,
  ): AssessmentCategory | undefined {
    // 1. Explicit value always wins
    if (explicit) return explicit;

    // 2. Policy category default
    if (categoryId && policy?.categoryWeights) {
      const cat = policy.categoryWeights.find(c => c.categoryId === categoryId);
      if (cat?.defaultAssessmentCategory) return cat.defaultAssessmentCategory;
    }

    // 3. Heuristic from assignment type / category name
    const typeLower = (assignmentType || '').toLowerCase();
    const FORMATIVE_TYPES = ['quiz', 'quizzes', 'homework', 'participation', 'classwork', 'warmup', 'bellringer', 'practice'];
    const SUMMATIVE_TYPES = ['test', 'tests', 'exam', 'exams', 'final', 'midterm', 'project', 'projects', 'presentation', 'presentations', 'benchmark'];

    if (FORMATIVE_TYPES.some(t => typeLower.includes(t))) return 'formative';
    if (SUMMATIVE_TYPES.some(t => typeLower.includes(t))) return 'summative';

    return undefined;
  }
}

/** ACAD-10.B01 — the audit event of one recorded mark: the assignment's entry and the grade it recalculates. */
function gradeRecordedEvent(
  schoolId: string,
  entityKey: string,
  assignmentId: string,
  previous: Pick<Grade, 'assignments' | 'numericGrade' | 'letterGrade'> | undefined,
  entry: AssignmentGrade,
  calculated: { numericGrade?: number; letterGrade?: string },
): AcademicAuditEvent {
  const mark = (a?: AssignmentGrade) => a
    ? { earnedPoints: a.earnedPoints ?? null, possiblePoints: a.possiblePoints, isMissing: !!a.isMissing, isExcused: !!a.isExcused }
    : null;
  const field = `assignment.${assignmentId}`;
  return {
    schoolId,
    action: 'GRADE_RECORDED',
    target: { type: 'Grade', id: entityKey },
    before: { [field]: mark(previous?.assignments?.find((a) => a.assignmentId === assignmentId)), numericGrade: previous?.numericGrade ?? null, letterGrade: previous?.letterGrade ?? null },
    after: { [field]: mark(entry), numericGrade: calculated.numericGrade ?? null, letterGrade: calculated.letterGrade ?? null },
  };
}

/** Pass/fail against the school's own pass mark; null (not judged) when the policy has none. */
function passedAgainst(numericGrade: number, policy: Pick<GradingPolicyEntity, 'minimumPassingGrade'> | null): boolean | null {
  const mark = policy?.minimumPassingGrade;
  return typeof mark === 'number' && Number.isFinite(mark) ? numericGrade >= mark : null;
}
