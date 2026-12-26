/**
 * Section Enrollment Service
 *
 * Manages student enrollment in course sections (junction entity).
 * Atomically updates section currentEnrollment counter.
 *
 * Ed-Fi Alignment:
 * - Maps to Ed-Fi StudentSectionAssociation
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Optional,
} from '@nestjs/common';
import { decodeKey, flaggedRefusal, matchesSearch, queryEveryPage, searchTerm, academicFlag, academicFlagOn, localIsoDate } from '@app/common-utils';
import { associationCoversDate } from './roster-as-of';
import { assertBeginDate, recordsBefore } from './section-begin-date';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { Course, CourseSection } from '../common/entities/course.entity';
import {
  SectionEnrollment,
  sectionEnrollmentKey,
  createSectionEnrollmentEntity,
} from '../common/entities/section-enrollment.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import {
  StudentSectionResponseDto,
  SectionRollNumbersDto,
  SectionRollNumbersResponseDto,
  SectionRosterResponseDto,
  SectionBatchEnrollResponseDto,
  type SectionEligibleStudentDto,
  type SectionGradeMismatchReportDto,
  type SectionEligibleStudentsResponseDto,
  sectionMeetings,
  type SectionDropReason,
  type SectionMoveResponseDto,
  isGradeInList,
} from '@aibrains/shared-types';
import { assertStudentAtGuardSchool } from '../students/student-school-binding';
import { assertFamilyOwnStudent } from '../students/family-own-student';
import { SectionRulesService, effectiveDateIssue, todayIso } from './section-rules.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { SECTION_OPEN, assertSectionOpen, sectionClosedException, sectionLockEnforced, sectionWriteBlock } from '../common/section-state';
import { needsSchoolDays, rosterConflict } from './roster-checks';
import { membersOutsideCourse } from './grade-mismatch';
import { isEnrolled, readYearEnrollments } from '../enrollment/enrollment-counts';
import { endSectionAssociationItems, type SectionAssociationEnd, type TransactItem } from './section-association-end';
import { schoolDay } from '../common/services/school-day';

@Injectable()
export class SectionEnrollmentService {
  private readonly logger = new Logger(SectionEnrollmentService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly dataScopeService: DataScopeService,
    private readonly sectionRules: SectionRulesService,
    private readonly audit: AcademicAuditService,
    @Optional() private readonly identityClient?: IdentityClientService,
  ) {}

  /** The student's live classrooms in a year, across every page. */
  async studentSectionsInYear(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    studentId: string,
    academicYearId: string,
  ): Promise<CourseSection[]> {
    // gsi2pk is the bare student id, shared across tenants: filter by tenant (CORE-1.B07).
    const memberships = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI2', studentId, `SEC_ENROLL#${academicYearId}#`, 'begins_with',
        'isActive = :isActive AND tenantId = :tenantId AND schoolId = :schoolId',
        { ':isActive': true, ':tenantId': context.tenantId, ':schoolId': schoolId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const sections = await Promise.all(memberships.map((m) =>
      this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(m.schoolId, m.sectionId))));
    return sections.filter((s): s is CourseSection => !!s && s.isActive !== false);
  }

  /**
   * ACAD-3.B01 (#1246.1) — not the same course twice in a year, and not two
   * classrooms at the same day and period. A new refusal, so it runs behind
   * `acadEnrollRosterChecks`: off skips it, warn logs and counts
   * `AcadEnrollRosterCheck` by code, enforce refuses with 409.
   */
  private async checkRoster(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    section: CourseSection,
    studentId: string,
    leavingSectionId?: string,
  ): Promise<void> {
    const mode = await academicFlag('acadEnrollRosterChecks', context.tenantId);
    if (mode !== 'warn' && mode !== 'enforce') return;
    const others = (await this.studentSectionsInYear(client, context, schoolId, studentId, section.academicYearId))
      .filter((s) => s.sectionId !== leavingSectionId);
    // Already here: the enroll transaction refuses it as SECTION_STUDENT_ALREADY_ENROLLED.
    if (others.length === 0 || others.some((s) => s.sectionId === section.sectionId)) return;
    const schoolDays = needsSchoolDays([section, ...others]) ? await this.sectionRules.schoolDays(schoolId, context) : [];
    const times = others.length > 0 ? (await this.sectionRules.periodDetails(schoolId, context)).times : undefined;
    const conflict = rosterConflict(section, others, schoolDays, times);
    if (!conflict) return;
    this.logger.warn(`enrollStudent: ${conflict.code} mode=${mode} sectionId=${section.sectionId}`);
    if (flaggedRefusal(mode, 'AcadEnrollRosterCheck', { service: 'academics', code: conflict.code })) {
      throw new ConflictException(conflict);
    }
  }

  /**
   * ACAD-2.B02 (#1246.1) — only students in the course's grades join its
   * sections; Ed-Fi reports count section students under the course's grades.
   * Skipped when the section has no course row or the course lists no grades.
   * A new refusal, so it runs behind `acadEnrollGradeCheck`: off skips it,
   * warn logs and counts `AcadEnrollGradeMismatch`, enforce refuses.
   */
  private async checkStudentGrade(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    section: CourseSection,
    studentId: string,
    student: { firstName?: string; lastName?: string; currentGradeLevel?: string },
  ): Promise<void> {
    const mode = await academicFlag('acadEnrollGradeCheck', context.tenantId);
    if ((mode !== 'warn' && mode !== 'enforce') || !section.courseId) return;
    const course = await this.dynamoDBClient.getItem<Course>(
      client,
      context.tenantId,
      EntityKeyBuilder.course(schoolId, section.courseId),
    );
    const courseGrades = course?.gradeLevels ?? [];
    const studentGrade = student.currentGradeLevel;
    if (courseGrades.length === 0 || (studentGrade && isGradeInList(studentGrade, courseGrades))) return;

    this.logger.warn(`enrollStudent: grade outside course mode=${mode} sectionId=${section.sectionId} courseId=${section.courseId}`);
    if (!flaggedRefusal(mode, 'AcadEnrollGradeMismatch', { service: 'academics' })) return;
    const who = [student.firstName, student.lastName].filter(Boolean).join(' ') || `Student ${studentId}`;
    const courseLabel = course?.courseName ?? 'this course';
    throw new BadRequestException({
      code: 'SECTION_STUDENT_GRADE_NOT_IN_COURSE',
      message: studentGrade
        ? `${who} is in ${studentGrade}; ${courseLabel} is for ${courseGrades.join(', ')}.`
        : `${who} has no current grade, so they can't join ${courseLabel} (for ${courseGrades.join(', ')}).`,
      meta: { studentGrade, courseGrades },
    });
  }

  /**
   * Enroll a student in a section
   *
   * Validates:
   * - Section exists and is active
   * - Section is not at capacity
   * - Student is not already enrolled in this section
   * - Student's current grade is one of the course's grades (flag
   *   `acadEnrollGradeCheck`)
   * - Not in another classroom of the course, nor one meeting at the same
   *   time, this year (flag `acadEnrollRosterChecks`)
   *
   * Atomically increments section currentEnrollment counter.
   */
  async enrollStudent(
    sectionId: string,
    schoolId: string,
    studentId: string,
    context: RequestContext,
    beginDate?: string,
  ): Promise<StudentSectionResponseDto> {
    this.logger.debug(`enrollStudent: entry, sectionId=${sectionId}, schoolId=${schoolId}, studentId=${studentId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const tableName = this.dynamoDBClient.getTableName();

    // Validate section exists and is active (pre-check for better error messages)
    const section = await this.dynamoDBClient.getItem<CourseSection>(
      client,
      context.tenantId,
      EntityKeyBuilder.section(schoolId, sectionId),
    );

    if (!section) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    }

    if (!section.isActive) {
      throw new BadRequestException({ code: 'SECTION_INACTIVE', message: `Section ${sectionId} is inactive` });
    }
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sections.enroll', section);

    if (section.currentEnrollment >= section.maxEnrollment) {
      throw new BadRequestException({
        code: 'SECTION_AT_CAPACITY',
        message: `Section ${sectionId} is at capacity (${section.maxEnrollment}/${section.maxEnrollment})`,
      });
    }

    // Write authorization: Teacher can only enroll students in their own sections
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to enroll students in this section' });
    }

    // Validate student exists (SP4-3)
    const student = await this.dynamoDBClient.getItem<{ entityType: string; firstName?: string; lastName?: string; status?: string; studentNumber?: string; currentGradeLevel?: string }>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
    );
    if (!student) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: `Student ${studentId} not found` });
    }
    if (student.status === 'inactive' || student.status === 'withdrawn') {
      throw new BadRequestException({ code: 'STUDENT_NOT_ACTIVE', message: `Student ${studentId} is ${student.status} and cannot be enrolled` });
    }

    await this.checkStudentGrade(client, context, schoolId, section, studentId, student);
    await this.checkRoster(client, context, schoolId, section, studentId);

    // Validate student has active annual enrollment for this school/year (SP4-3, SP5-1)
    const annualEnrollment = await this.dynamoDBClient.getItem<{
      entityType: string;
      status?: string;
      entryDate?: string;
      exitWithdrawDate?: string;
      enrollmentDate?: string;
      withdrawalDate?: string;
    }>(
      client,
      context.tenantId,
      EntityKeyBuilder.enrollment(schoolId, section.academicYearId, studentId),
    );
    if (!annualEnrollment) {
      throw new BadRequestException({
        code: 'STUDENT_NOT_ENROLLED_FOR_YEAR',
        message: `Student must have an active enrollment at school ${schoolId} in academic year ${section.academicYearId}`,
      });
    }

    // Verify enrollment is in an active status (not withdrawn/transferred/graduated)
    const activeStatuses = ['enrolled', 'active', 'pending'];
    if (annualEnrollment.status && !activeStatuses.includes(annualEnrollment.status)) {
      throw new BadRequestException({
        code: 'STUDENT_NOT_ENROLLED_FOR_YEAR',
        message: `Student ${studentId} has a "${annualEnrollment.status}" enrollment and cannot be rostered into a section`,
      });
    }

    // Verify enrollment date range is current (not past-exited)
    const exitDate = annualEnrollment.exitWithdrawDate || annualEnrollment.withdrawalDate;
    if (exitDate) {
      const today = localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
      if (exitDate < today) {
        throw new BadRequestException({
          code: 'STUDENT_NOT_ENROLLED_FOR_YEAR',
          message: `Student ${studentId}'s enrollment ended on ${exitDate} and cannot be rostered into a section`,
        });
      }
    }

    this.logger.debug(`enrollStudent: validation passed, sectionId=${sectionId}, studentId=${studentId}, currentEnrollment=${section.currentEnrollment}, maxEnrollment=${section.maxEnrollment}`);

    if (beginDate) {
      await assertBeginDate(this.identityClient, context, schoolId, section, annualEnrollment, beginDate);
      const ended = await this.dynamoDBClient.getItem<SectionEnrollment>(client, context.tenantId, sectionEnrollmentKey(schoolId, sectionId, studentId));
      const lastDay = ended?.isActive ? undefined : (ended?.endDate ?? ended?.droppedAt)?.slice(0, 10);
      if (lastDay && beginDate <= lastDay) {
        throw new BadRequestException({
          code: 'SECTION_BEGIN_DATE_INVALID',
          message: `The student was already in this classroom until ${lastDay}.`,
          meta: { beginDate, endDate: lastDay },
        });
      }
    }

    // Build student display name for denormalization
    const studentName = student.firstName && student.lastName
      ? `${student.firstName} ${student.lastName}`
      : undefined;

    // Create section enrollment entity
    const enrollment = createSectionEnrollmentEntity(
      context.tenantId,
      schoolId,
      sectionId,
      studentId,
      {
        courseId: section.courseId,
        academicYearId: section.academicYearId,
        courseCode: section.courseCode,
        courseName: section.courseName,
        sectionNumber: section.sectionNumber,
        studentName,
        studentNumber: student.studentNumber,
        currentGradeLevel: student.currentGradeLevel,
        enrolledBy: context.userId,
      },
    );

    if (beginDate) enrollment.beginDate = beginDate;

    // Atomic transaction: insert enrollment + increment counter + capacity guard
    // (+ the classroom still open, under the ACAD-3.B10 lock).
    const lock = await sectionLockEnforced(context.tenantId);
    try {
      await this.audit.transact(client, context, [
        {
          // Insert enrollment (fails if already exists and active)
          Put: {
            TableName: tableName,
            Item: enrollment,
            ConditionExpression: 'attribute_not_exists(entityKey) OR isActive = :false',
            ExpressionAttributeValues: { ':false': false },
          },
        },
        {
          // Increment counter with capacity guard
          Update: {
            TableName: tableName,
            Key: {
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.section(schoolId, sectionId),
            },
            UpdateExpression: 'SET currentEnrollment = currentEnrollment + :inc, updatedAt = :updatedAt',
            ConditionExpression: `currentEnrollment < maxEnrollment AND isActive = :true${lock ? ` AND ${SECTION_OPEN.condition}` : ''}`,
            ...(lock && { ExpressionAttributeNames: { ...SECTION_OPEN.names } }),
            ExpressionAttributeValues: {
              ':inc': 1,
              ':updatedAt': new Date().toISOString(),
              ':true': true,
              ...(lock && SECTION_OPEN.values),
            },
          },
        },
        {
          // The school enrollment read above is still active: an exit that commits first refuses the add.
          ConditionCheck: {
            TableName: tableName,
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.enrollment(schoolId, section.academicYearId, studentId) },
            ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(#status) OR #status IN (:enrolled, :active, :pending))',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':enrolled': 'enrolled', ':active': 'active', ':pending': 'pending' },
          },
        },
      ], [{
        schoolId,
        action: 'SECTION_STUDENT_ENROLLED',
        target: { type: 'StudentSectionAssociation', id: enrollment.entityKey },
        after: { isActive: true, beginDate: beginDate ?? enrollment.enrolledAt.slice(0, 10), sectionId, courseId: section.courseId },
      }]);
    } catch (error: any) {
      if (error.name === 'TransactionCanceledException') {
        const reasons = error.CancellationReasons || [];
        // First item = Put (duplicate), Second item = Update (capacity)
        if (reasons[0]?.Code === 'ConditionalCheckFailed') {
          throw new ConflictException({
            code: 'SECTION_STUDENT_ALREADY_ENROLLED',
            message: `Student ${studentId} is already enrolled in section ${sectionId}`,
          });
        }
        // A TransactionConflict here is an exit of the same enrollment in flight.
        if (reasons[2]?.Code === 'ConditionalCheckFailed' || reasons[2]?.Code === 'TransactionConflict') {
          throw new ConflictException({
            code: 'ENROLLMENT_CHANGED',
            message: `Student ${studentId}'s school enrollment changed meanwhile and cannot be rostered into a section; reload and try again`,
          });
        }
        if (reasons[1]?.Code === 'ConditionalCheckFailed') {
          if (lock) await this.throwIfClosed(client, context, schoolId, sectionId);
          throw new BadRequestException({
            code: 'SECTION_AT_CAPACITY',
            message: `Section ${sectionId} is at capacity or inactive`,
          });
        }
      }
      throw error;
    }

    this.logger.debug(`enrollStudent: transaction committed, sectionId=${sectionId}, studentId=${studentId}, courseId=${section.courseId}`);
    this.logger.log(
      `Student ${studentId} enrolled in section ${sectionId} (${section.courseCode}-${section.sectionNumber})`,
    );

    return {
      studentId: enrollment.studentId,
      studentName: enrollment.studentName,
      studentNumber: enrollment.studentNumber,
      currentGradeLevel: enrollment.currentGradeLevel,
      sectionId: enrollment.sectionId,
      enrolledAt: enrollment.enrolledAt,
      enrolledBy: enrollment.enrolledBy,
    };
  }

  /** After a cancelled write on the section row: SECTION_CLOSED when a close won the race. */
  private async throwIfClosed(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    sectionId: string,
  ): Promise<void> {
    const now = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    const block = now ? sectionWriteBlock(now) : undefined;
    if (block) throw sectionClosedException(block);
  }

  /**
   * ACAD-3.B02 (#1246.2) — enroll many students, each through `enrollStudent`
   * with all its checks and its own transaction, so one refusal never undoes
   * another student's place. Problems with the classroom itself refuse the
   * whole request before anyone is enrolled.
   */
  async enrollStudents(
    sectionId: string,
    schoolId: string,
    studentIds: string[],
    context: RequestContext,
    beginDate?: string,
  ): Promise<SectionBatchEnrollResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section) throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    if (!section.isActive) throw new BadRequestException({ code: 'SECTION_INACTIVE', message: `Section ${sectionId} is inactive` });
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to enroll students in this section' });
    }
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sections.enrollBatch', section);

    const results: SectionBatchEnrollResponseDto['results'] = [];
    for (const studentId of [...new Set(studentIds)]) {
      try {
        await this.enrollStudent(sectionId, schoolId, studentId, context, beginDate);
        results.push({ studentId, status: 'enrolled' });
      } catch (error) {
        if (!(error instanceof HttpException)) {
          this.logger.error(`enrollStudents: unexpected failure sectionId=${sectionId}`, error as Error);
          results.push({ studentId, status: 'refused', code: 'ENROLL_FAILED', message: 'The student could not be enrolled; try again.' });
          continue;
        }
        const body = error.getResponse();
        const refusal = typeof body === 'object' && body ? body as { code?: string; message?: string | string[] } : {};
        results.push({
          studentId,
          status: 'refused',
          code: refusal.code ?? 'ENROLL_REFUSED',
          message: Array.isArray(refusal.message) ? refusal.message.join('; ') : refusal.message ?? error.message,
        });
      }
    }
    this.logger.log(`enrollStudents: sectionId=${sectionId} enrolled=${results.filter((r) => r.status === 'enrolled').length} refused=${results.filter((r) => r.status === 'refused').length}`);
    return { results };
  }

  /** `endSectionAssociationItems` on this service's table. */
  endAssociationItems(
    context: RequestContext,
    schoolId: string,
    sectionId: string,
    studentId: string,
    end: SectionAssociationEnd,
  ): TransactItem[] {
    return endSectionAssociationItems(this.dynamoDBClient.getTableName(), context, schoolId, sectionId, studentId, end);
  }

  /** Today where the school is. */
  async today(context: RequestContext): Promise<string> {
    return this.identityClient ? schoolDay(this.identityClient, context) : todayIso();
  }

  private async timeZone(context: RequestContext): Promise<string | null> {
    return this.identityClient ? this.identityClient.getTenantTimezone(context) : null;
  }

  /** A section association's last day: today by default, never before it began nor more than a day ahead. */
  resolveEndDate(enrollment: Pick<SectionEnrollment, 'enrolledAt' | 'beginDate'>, endDate: string | undefined, timeZone?: string | null, now = new Date()): string {
    const date = endDate ?? localIsoDate(timeZone, now);
    // A back-dated move begins the association before the row was written.
    const began = enrollment.beginDate?.slice(0, 10) ?? (enrollment.enrolledAt && localIsoDate(timeZone, new Date(enrollment.enrolledAt)));
    const ahead = effectiveDateIssue(date, now).length > 0;
    if (ahead || (began && date < began)) {
      throw new BadRequestException({
        code: 'SECTION_END_DATE_INVALID',
        message: ahead ? 'The last day can be today or an earlier date.' : 'The last day is before the student joined the classroom.',
        meta: { endDate: date, ...(began && { enrolledOn: began }) },
      });
    }
    return date;
  }

  /**
   * Correct the day a student's place in a classroom began. Refused when
   * attendance or marks are already recorded before the new day.
   */
  async correctBeginDate(
    sectionId: string,
    schoolId: string,
    studentId: string,
    beginDate: string,
    context: RequestContext,
  ): Promise<{ sectionId: string; studentId: string; beginDate: string }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const key = sectionEnrollmentKey(schoolId, sectionId, studentId);
    const [section, enrollment] = await Promise.all([
      this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId)),
      this.dynamoDBClient.getItem<SectionEnrollment>(client, context.tenantId, key),
    ]);
    if (!section) throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    if (!enrollment || !enrollment.isActive) {
      throw new NotFoundException({ code: 'SECTION_STUDENT_NOT_ENROLLED', message: `Student ${studentId} is not enrolled in section ${sectionId}` });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this section' });
    }
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sections.beginDate', section);
    const schoolEnrollment = await this.dynamoDBClient.getItem<{ entryDate?: string; enrollmentDate?: string }>(
      client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, section.academicYearId, studentId),
    );
    if (!schoolEnrollment) {
      throw new BadRequestException({ code: 'STUDENT_NOT_ENROLLED_FOR_YEAR', message: `Student ${studentId} has no school enrollment for this year` });
    }
    await assertBeginDate(this.identityClient, context, schoolId, section, schoolEnrollment, beginDate);
    const found = await recordsBefore(this.dynamoDBClient, client, context.tenantId, section, studentId, beginDate);
    if (found) {
      throw new ConflictException({
        code: 'SECTION_BEGIN_DATE_HAS_RECORDS',
        message: `The student already has ${found} recorded before ${beginDate}.`,
        meta: { beginDate, records: found },
      });
    }
    const was = (enrollment.beginDate ?? enrollment.enrolledAt).slice(0, 10);
    if (was !== beginDate) {
      await this.audit.transact(client, context, [{
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: key },
          UpdateExpression: 'SET beginDate = :begin, updatedAt = :now, updatedBy = :by',
          ConditionExpression: 'isActive = :true',
          ExpressionAttributeValues: { ':begin': beginDate, ':now': new Date().toISOString(), ':by': context.userId, ':true': true },
        },
      }], [{
        schoolId,
        action: 'SECTION_STUDENT_BEGIN_DATE_CORRECTED',
        target: { type: 'StudentSectionAssociation', id: key },
        before: { beginDate: was },
        after: { beginDate, sectionId, courseId: section.courseId },
      }]);
    }
    return { sectionId, studentId, beginDate };
  }

  /**
   * Remove a student from a section (drop). ACAD-3.B04 (#1246.4): ends the
   * StudentSectionAssociation with a bounded reason and an end date, and
   * writes the academic audit row in the same transaction (ADR-07).
   */
  async dropStudent(
    sectionId: string,
    schoolId: string,
    studentId: string,
    context: RequestContext,
    drop: { reason?: SectionDropReason; endDate?: string } = {},
  ): Promise<void> {
    this.logger.debug(`dropStudent: entry, sectionId=${sectionId}, schoolId=${schoolId}, studentId=${studentId}`);
    // Write authorization: Teacher can only drop students from their own sections
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to drop students from this section' });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const enrollmentKey = sectionEnrollmentKey(schoolId, sectionId, studentId);

    const enrollment = await this.dynamoDBClient.getItem<SectionEnrollment>(
      client,
      context.tenantId,
      enrollmentKey,
    );

    if (!enrollment || !enrollment.isActive) {
      throw new NotFoundException({
        code: 'SECTION_STUDENT_NOT_ENROLLED', message: `Student ${studentId} is not enrolled in section ${sectionId}`, meta: { studentId, sectionId },
      });
    }

    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sections.drop');
    const reason = drop.reason ?? 'other';
    const endDate = this.resolveEndDate(enrollment, drop.endDate, await this.timeZone(context));
    const now = new Date().toISOString();
    const lock = await sectionLockEnforced(context.tenantId);

    try {
      await this.audit.commit(client, context, this.endAssociationItems(context, schoolId, sectionId, studentId, { endDate, reason, now, lock }), [{
        schoolId,
        action: 'SECTION_STUDENT_DROPPED',
        target: { type: 'StudentSectionAssociation', id: enrollmentKey },
        before: { isActive: true },
        after: { isActive: false, endDate, dropReason: reason },
        reason,
      }]);
    } catch (error: any) {
      if (error.name === 'TransactionCanceledException') {
        const reasons = error.CancellationReasons || [];
        // Leg 0 = enrollment soft-delete (isActive guard) failing means the
        // enrollment changed concurrently between the read and the write —
        // surface a retryable Conflict instead of an unhandled 500.
        if (reasons[0]?.Code === 'ConditionalCheckFailed') {
          throw new ConflictException({
            code: 'SECTION_ENROLLMENT_CHANGED', message: `Student ${studentId}'s enrollment in section ${sectionId} changed concurrently; retry`, meta: { studentId, sectionId },
          });
        }
        if (reasons[1]?.Code === 'ConditionalCheckFailed' && lock) await this.throwIfClosed(client, context, schoolId, sectionId);
      }
      throw error;
    }

    this.logger.debug(`dropStudent: transaction committed, sectionId=${sectionId}, studentId=${studentId}`);
    this.logger.log(`Student ${studentId} dropped from section ${sectionId} reason=${reason}`);
  }

  /**
   * ACAD-3.B03 (#1246.3) — move a student to another classroom of the same
   * course and year in one transaction: the association here ends (reason
   * `moved`), one there begins, both counters move, and the audit row is
   * written with them (ADR-07, ADR-11). The target gets the capacity guard and
   * the 3.B01 roster checks against the student's other classrooms.
   */
  async moveStudent(
    sectionId: string,
    schoolId: string,
    studentId: string,
    move: { toSectionId: string; reason?: string; effectiveDate?: string },
    context: RequestContext,
    /** A classroom close moves its own students out after marking itself closed. */
    options: { fromClosingSection?: boolean } = {},
  ): Promise<SectionMoveResponseDto> {
    const { toSectionId } = move;
    if (toSectionId === sectionId) {
      throw new BadRequestException({ code: 'SECTION_MOVE_SAME_SECTION', message: 'The student is already in this classroom.', meta: { toSectionId } });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId) || !this.dataScopeService.isSectionInScope(scope, toSectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to move students between these classrooms' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [from, to, enrollment] = await Promise.all([
      this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId)),
      this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, toSectionId)),
      this.dynamoDBClient.getItem<SectionEnrollment>(client, context.tenantId, sectionEnrollmentKey(schoolId, sectionId, studentId)),
    ]);
    if (!from) throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    if (!to) throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${toSectionId} not found`, meta: { sectionId: toSectionId } });
    if (!enrollment || !enrollment.isActive) {
      throw new NotFoundException({ code: 'SECTION_STUDENT_NOT_ENROLLED', message: `Student ${studentId} is not enrolled in section ${sectionId}` });
    }
    if (!to.isActive) throw new BadRequestException({ code: 'SECTION_INACTIVE', message: `Section ${toSectionId} is inactive`, meta: { sectionId: toSectionId } });
    if (!options.fromClosingSection) await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sections.move', from);
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, toSectionId, 'sections.move', to);
    if (!from.courseId || to.courseId !== from.courseId || to.academicYearId !== from.academicYearId) {
      throw new BadRequestException({
        code: 'SECTION_MOVE_DIFFERENT_COURSE',
        message: 'A student moves only between classrooms of the same course and year.',
        meta: { toSectionId },
      });
    }
    if (to.currentEnrollment >= to.maxEnrollment) {
      throw new BadRequestException({ code: 'SECTION_AT_CAPACITY', message: `Section ${toSectionId} is at capacity`, meta: { sectionId: toSectionId } });
    }
    await this.checkRoster(client, context, schoolId, to, studentId, sectionId);

    const effectiveDate = this.resolveEndDate(enrollment, move.effectiveDate, await this.timeZone(context));
    const now = new Date().toISOString();
    const arriving = {
      ...createSectionEnrollmentEntity(context.tenantId, schoolId, toSectionId, studentId, {
        courseId: to.courseId,
        academicYearId: to.academicYearId,
        courseCode: to.courseCode,
        courseName: to.courseName,
        sectionNumber: to.sectionNumber,
        studentName: enrollment.studentName,
        studentNumber: enrollment.studentNumber,
        currentGradeLevel: enrollment.currentGradeLevel,
        enrolledBy: context.userId,
      }),
      beginDate: effectiveDate,
    };
    const table = this.dynamoDBClient.getTableName();
    const lock = await sectionLockEnforced(context.tenantId);
    const fromLock = lock && !options.fromClosingSection;
    const items = [
      ...this.endAssociationItems(context, schoolId, sectionId, studentId, { endDate: effectiveDate, reason: 'moved', now, lock: fromLock }),
      {
        Put: {
          TableName: table,
          Item: arriving,
          ConditionExpression: 'attribute_not_exists(entityKey) OR isActive = :false',
          ExpressionAttributeValues: { ':false': false },
        },
      },
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, toSectionId) },
          UpdateExpression: 'SET currentEnrollment = currentEnrollment + :inc, updatedAt = :updatedAt',
          ConditionExpression: `currentEnrollment < maxEnrollment AND isActive = :true${lock ? ` AND ${SECTION_OPEN.condition}` : ''}`,
          ...(lock && { ExpressionAttributeNames: { ...SECTION_OPEN.names } }),
          ExpressionAttributeValues: { ':inc': 1, ':updatedAt': now, ':true': true, ...(lock && SECTION_OPEN.values) },
        },
      },
    ];
    try {
      await this.audit.commit(client, context, items, [{
        schoolId,
        action: 'SECTION_STUDENT_MOVED',
        target: { type: 'StudentSectionAssociation', id: sectionEnrollmentKey(schoolId, sectionId, studentId) },
        before: { sectionId },
        after: { sectionId: toSectionId, effectiveDate },
        ...(move.reason && { reason: move.reason }),
      }]);
    } catch (error) {
      const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (cancelled.name === 'TransactionCanceledException') {
        const failed = (i: number) => cancelled.CancellationReasons?.[i]?.Code === 'ConditionalCheckFailed';
        if (failed(1) && fromLock) await this.throwIfClosed(client, context, schoolId, sectionId);
        if (failed(0) || failed(1)) {
          throw new ConflictException({ code: 'SECTION_ENROLLMENT_CHANGED', message: `Student ${studentId}'s place in section ${sectionId} changed concurrently; retry` });
        }
        if (failed(2)) {
          throw new ConflictException({ code: 'SECTION_STUDENT_ALREADY_ENROLLED', message: `Student ${studentId} is already in section ${toSectionId}`, meta: { sectionId: toSectionId } });
        }
        if (failed(3)) {
          if (lock) await this.throwIfClosed(client, context, schoolId, toSectionId);
          throw new BadRequestException({ code: 'SECTION_AT_CAPACITY', message: `Section ${toSectionId} is at capacity or inactive`, meta: { sectionId: toSectionId } });
        }
      }
      throw error;
    }
    this.logger.log(`moveStudent: studentId=${studentId} from=${sectionId} to=${toSectionId}`);
    return { studentId, fromSectionId: sectionId, toSectionId, effectiveDate };
  }

  /**
   * ACAD-5.B09 (#1260.1) — set or clear roll numbers on the classroom's
   * current StudentSectionAssociations in one transaction with one audit
   * row. Builds the POL-A1 recommended default (the roll lives on the dated
   * association; which classroom is the register is the school's choice,
   * POL-A5), staged behind `acadRollNumbers` (default off).
   */
  async setRollNumbers(
    sectionId: string,
    schoolId: string,
    dto: SectionRollNumbersDto,
    context: RequestContext,
  ): Promise<SectionRollNumbersResponseDto> {
    if (!(await academicFlagOn('acadRollNumbers', context.tenantId))) {
      throw new ConflictException({ code: 'ROLL_NUMBERS_DISABLED', message: 'Roll numbers are not turned on for this tenant (POL-A1)', meta: { flag: 'acadRollNumbers' } });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }
    await this.dataScopeService.checkSectionWrite(schoolId, sectionId, context, 'sections.rollNumbers', scope);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // The section's roll token is read before the rolls, both consistently: a PUT that commits after
    // this read moves the token, so this one cannot commit on rolls it did not see.
    const section = await this.dynamoDBClient.getItem<CourseSection & { rollNumbersVersion?: number }>(
      client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId), true,
    );
    if (!section) throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sections.rollNumbers', section);

    const ids = dto.items.map((i) => i.studentId);
    const repeated = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (repeated.length) {
      throw new BadRequestException({ code: 'ROLL_NUMBER_STUDENT_REPEATED', message: 'A student appears more than once', meta: { studentIds: [...new Set(repeated)] } });
    }
    const current = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.query<SectionEnrollment>(
        client, context.tenantId, `SEC_ENROLL#${schoolId}#${sectionId}#`, 'isActive = :isActive', { ':isActive': true }, undefined, limit, startKey, true,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const members = new Map(current.map((m) => [m.studentId, m]));
    const missing = ids.filter((id) => !members.has(id));
    if (missing.length) {
      throw new BadRequestException({ code: 'SECTION_STUDENT_NOT_ENROLLED', message: 'These students are not in this classroom', meta: { studentIds: missing } });
    }

    const next = new Map([...members].map(([id, m]) => [id, m.rollNumber ?? null]));
    for (const { studentId, rollNumber } of dto.items) next.set(studentId, rollNumber);
    const holders = new Map<string, string[]>();
    for (const [id, roll] of next) {
      if (roll === null) continue;
      const key = roll.toLowerCase();
      holders.set(key, [...(holders.get(key) ?? []), id]);
    }
    const taken = [...holders].filter(([, holding]) => holding.length > 1).map(([, studentIds]) => ({ rollNumber: next.get(studentIds[0])!, studentIds: studentIds.sort() }));
    if (taken.length) {
      throw new ConflictException({ code: 'ROLL_NUMBER_TAKEN', message: 'A roll number would be held by more than one student in this classroom', meta: { taken } });
    }

    const changed = dto.items.filter(({ studentId, rollNumber }) => (members.get(studentId)!.rollNumber ?? null) !== rollNumber);
    if (changed.length) {
      const table = this.dynamoDBClient.getTableName();
      const now = new Date().toISOString();
      const token = section.rollNumbersVersion;
      const items = [{
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId) },
          UpdateExpression: 'SET rollNumbersVersion = if_not_exists(rollNumbersVersion, :zero) + :inc',
          ConditionExpression: token === undefined ? 'attribute_not_exists(rollNumbersVersion)' : 'rollNumbersVersion = :token',
          ExpressionAttributeValues: { ':zero': 0, ':inc': 1, ...(token !== undefined && { ':token': token }) },
        },
      }, ...changed.map(({ studentId, rollNumber }) => ({
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: sectionEnrollmentKey(schoolId, sectionId, studentId) },
          UpdateExpression: rollNumber === null ? 'REMOVE rollNumber SET updatedAt = :now' : 'SET rollNumber = :roll, updatedAt = :now',
          ConditionExpression: 'isActive = :true',
          ExpressionAttributeValues: { ':true': true, ':now': now, ...(rollNumber !== null && { ':roll': rollNumber }) },
        },
      }))];
      try {
        await this.audit.commit(client, context, items, [{
          schoolId,
          action: 'SECTION_ROLL_NUMBERS_SET',
          target: { type: 'Section', id: sectionId },
          before: { rollNumbers: Object.fromEntries(changed.map((c) => [c.studentId, members.get(c.studentId)!.rollNumber ?? null])) },
          after: { rollNumbers: Object.fromEntries(changed.map((c) => [c.studentId, c.rollNumber])) },
        }]);
      } catch (error) {
        if ((error as { name?: string }).name === 'TransactionCanceledException') {
          if ((error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
            throw new ConflictException({ code: 'ROLL_NUMBERS_CHANGED', message: 'The classroom\'s roll numbers changed meanwhile; read the roster again and retry' });
          }
          throw new ConflictException({ code: 'SECTION_ENROLLMENT_CHANGED', message: 'A student left this classroom meanwhile; read the roster again and retry' });
        }
        throw error;
      }
    }
    this.logger.log(`setRollNumbers: sectionId=${sectionId} requested=${dto.items.length} changed=${changed.length}`);
    return { sectionId, updated: changed.length, items: dto.items.map(({ studentId, rollNumber }) => ({ studentId, rollNumber })) };
  }

  /** A classroom's active memberships, across every page. */
  activeMembers(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    sectionId: string,
  ): Promise<SectionEnrollment[]> {
    return queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
        'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  /**
   * ACAD-3.B07 (#1246.8) — the students of the classroom's year in the
   * course's grades who are not in it yet, each with whether they can join
   * and, if not, the enroll's own refusal code: not active, not enrolled for
   * the year (or its enrollment ended), already in a classroom of the course,
   * or in a classroom meeting at the same time (the 3.B01 rule). A student's
   * grade is their current grade, as the enroll reads it. Every read covers
   * all pages; students outside the caller's scope are left out.
   */
  async eligibleStudents(
    sectionId: string,
    schoolId: string,
    search: string | undefined,
    context: RequestContext,
  ): Promise<SectionEligibleStudentsResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section || !section.courseId || section.isActive === false) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }
    const course = await this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, section.courseId));
    const courseGrades = course?.gradeLevels ?? [];
    const term = searchTerm(search);

    const [enrollments, sections] = await Promise.all([
      readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, section.academicYearId),
      this.sectionRules.yearSections(client, context, schoolId, section.academicYearId),
    ]);
    const schoolDays = needsSchoolDays([section, ...sections]) ? await this.sectionRules.schoolDays(schoolId, context) : [];
    const times = (await this.sectionRules.periodDetails(schoolId, context)).times;
    const mine = new Set(sectionMeetings(section, schoolDays).map((m) => `${m.dayOfWeek}|${m.classPeriodId}`));
    const related = sections.filter((s) => s.sectionId !== sectionId && (
      s.courseId === section.courseId || sectionMeetings(s, schoolDays).some((m) => mine.has(`${m.dayOfWeek}|${m.classPeriodId}`))
    ));
    const [here, ...rosters] = await Promise.all([sectionId, ...related.map((s) => s.sectionId)]
      .map((id) => this.activeMembers(client, context, schoolId, id)));
    const hereIds = new Set(here.map((m) => m.studentId));
    const placesOf = new Map<string, CourseSection[]>();
    related.forEach((s, i) => {
      for (const m of rosters[i]) placesOf.set(m.studentId, [...(placesOf.get(m.studentId) ?? []), s]);
    });

    const notHere = enrollments.filter((e) => !hereIds.has(e.studentId) && this.dataScopeService.isStudentInScope(scope, e.studentId));
    const students = notHere.length
      ? await this.dynamoDBClient.batchGetItems<{ entityKey: string; studentNumber?: string; firstName?: string; lastName?: string; status?: string; currentGradeLevel?: string }>(
          client, notHere.map((e) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(e.studentId) })))
      : [];
    const byKey = new Map(students.map((st) => [st.entityKey, st]));
    // The enroll's own grade check (2.B02) reads the student's current grade.
    const gradeOf = (e: (typeof notHere)[number]) => byKey.get(EntityKeyBuilder.student(e.studentId))?.currentGradeLevel ?? e.gradeLevel;
    const candidates = notHere.filter((e) => {
      const grade = gradeOf(e);
      return courseGrades.length === 0 || (!!grade && isGradeInList(grade, courseGrades));
    });
    const today = localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);

    const items: SectionEligibleStudentDto[] = candidates.map((e) => {
      const st = byKey.get(EntityKeyBuilder.student(e.studentId));
      const base = {
        studentId: e.studentId,
        studentName: e.studentName ?? ([st?.firstName, st?.lastName].filter(Boolean).join(' ') || undefined),
        studentNumber: st?.studentNumber,
        currentGradeLevel: gradeOf(e),
        enrollmentStatus: e.status,
      };
      if (st?.status === 'inactive' || st?.status === 'withdrawn') return { ...base, eligible: false, reason: 'STUDENT_NOT_ACTIVE' as const };
      const exitDate = e.exitWithdrawDate || e.withdrawalDate;
      if ((!isEnrolled(e.status) && e.status !== 'pending') || (exitDate && exitDate < today)) {
        return { ...base, eligible: false, reason: 'STUDENT_NOT_ENROLLED_FOR_YEAR' as const };
      }
      const conflict = rosterConflict(section, placesOf.get(e.studentId) ?? [], schoolDays, times);
      return conflict ? { ...base, eligible: false, reason: conflict.code, meta: conflict.meta } : { ...base, eligible: true };
    })
      .filter((c) => !term || matchesSearch(term, c.studentName, c.studentNumber))
      .sort((a, b) => (a.studentName ?? a.studentId).localeCompare(b.studentName ?? b.studentId));
    return { sectionId, courseGrades, items, total: items.length };
  }

  /**
   * ACAD-3.B08 (#1246.9) — every active StudentSectionAssociation whose
   * student's grade is outside the classroom course's grades (2.B01
   * `isGradeInList`), per classroom, for a year or for every year. Read-only;
   * every read covers all pages. The student's current grade is used, or the
   * grade stored when they joined if their record has none; a student with
   * no grade at all is reported too, as the 2.B02 enroll check refuses them.
   * Only the classrooms and students in the caller's data scope are read:
   * a teacher sees their own classrooms.
   */
  async gradeMismatchReport(
    schoolId: string,
    academicYearId: string | undefined,
    context: RequestContext,
  ): Promise<SectionGradeMismatchReportDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const all = await queryEveryPage<CourseSection>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
        `attribute_exists(courseId) AND isActive = :true${academicYearId ? ' AND academicYearId = :y' : ''}`,
        { ':true': true, ...(academicYearId && { ':y': academicYearId }) },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const sections = all.filter((s) => this.dataScopeService.isSectionInScope(scope, s.sectionId));
    const courseIds = [...new Set(sections.map((s) => s.courseId as string))];
    const courses = courseIds.length
      ? await this.dynamoDBClient.batchGetItems<Course>(client, courseIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.course(schoolId, id) })))
      : [];
    const gradesOf = new Map(courses.map((c) => [c.courseId, c.gradeLevels ?? []]));
    const checked = sections.filter((s) => (gradesOf.get(s.courseId as string) ?? []).length > 0);
    const rosters = (await Promise.all(checked.map((s) => this.activeMembers(client, context, schoolId, s.sectionId))))
      .map((members) => members.filter((m) => this.dataScopeService.isStudentInScope(scope, m.studentId)));
    const studentIds = [...new Set(rosters.flat().map((m) => m.studentId))];
    const students = studentIds.length
      ? await this.dynamoDBClient.batchGetItems<{ entityKey: string; currentGradeLevel?: string; studentNumber?: string }>(
          client, studentIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })))
      : [];
    const studentByKey = new Map(students.map((st) => [st.entityKey, st]));

    const report: SectionGradeMismatchReportDto['sections'] = [];
    checked.forEach((section, i) => {
      const courseGrades = gradesOf.get(section.courseId as string) ?? [];
      const outside = membersOutsideCourse(rosters[i], (id) => studentByKey.get(EntityKeyBuilder.student(id)), courseGrades);
      if (outside.length) {
        report.push({
          sectionId: section.sectionId,
          sectionName: section.sectionName?.trim() || [section.courseName, section.sectionNumber].filter(Boolean).join(' '),
          courseId: section.courseId as string,
          courseName: section.courseName,
          academicYearId: section.academicYearId,
          courseGrades,
          students: outside,
        });
      }
    });
    return {
      schoolId,
      ...(academicYearId && { academicYearId }),
      sectionsChecked: checked.length,
      studentsChecked: rosters.reduce((n, r) => n + r.length, 0),
      mismatchCount: report.reduce((n, r) => n + r.students.length, 0),
      sections: report,
    };
  }

  /**
   * Get the roster (list of enrolled students) for a section
   */
  async getSectionRoster(
    sectionId: string,
    schoolId: string,
    context: RequestContext,
    date?: string,
  ): Promise<SectionRosterResponseDto> {
    this.logger.debug(`getSectionRoster: entry, sectionId=${sectionId}, schoolId=${schoolId}, date=${date ?? 'current'}`);
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Get section details
    const section = await this.dynamoDBClient.getItem<CourseSection>(
      client,
      context.tenantId,
      EntityKeyBuilder.section(schoolId, sectionId),
    );

    if (!section) {
      throw new NotFoundException(`Section ${sectionId} not found`);
    }

    // #1665 — every page: one 500-item page, filtered after the limit, could
    // drop current students from a classroom with a long history. With a
    // date (#1664), the roster is the associations that cover that date,
    // ended ones included; without one, the active associations.
    const rows = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
        undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const onRoster = rows.filter((e) => (date ? associationCoversDate(e, date) : e.isActive === true || (e.isActive as unknown) === 'true'));

    const students: StudentSectionResponseDto[] = onRoster.map(e => ({
      studentId: e.studentId,
      ...(e.rollNumber && { rollNumber: e.rollNumber }),
      studentName: e.studentName,
      studentNumber: e.studentNumber,
      currentGradeLevel: e.currentGradeLevel,
      sectionId: e.sectionId,
      enrolledAt: e.enrolledAt,
      enrolledBy: e.enrolledBy,
    }));

    this.logger.debug(`getSectionRoster: resultCount=${students.length}, sectionId=${sectionId}`);

    return {
      sectionId,
      courseName: section.courseName,
      sectionNumber: section.sectionNumber,
      students,
      totalCount: students.length,
    };
  }

  /**
   * Get all sections a student is enrolled in (for a given academic year).
   * Enriches each enrollment with section details (course name, teacher, room).
   */
  async getStudentSections(
    studentId: string,
    academicYearId: string,
    context: RequestContext,
    guardSchoolId?: string,
  ): Promise<StudentSectionResponseDto[]> {
    this.logger.debug(`getStudentSections: entry, studentId=${studentId}, academicYearId=${academicYearId}`);
    await assertStudentAtGuardSchool(this.dynamoDBClient, context, studentId, guardSchoolId, 'sections', this.logger);
    await assertFamilyOwnStudent(this.dataScopeService, context, studentId, guardSchoolId, 'sections', this.logger);
    // No year named: the school's current year, as the attendance reads do. Never the
    // literal "undefined" key prefix, which matched nothing and answered [] silently.
    academicYearId ||= (guardSchoolId && this.identityClient
      ? (await this.identityClient.getCurrentAcademicYear(guardSchoolId, context).catch(() => null))?.yearId
      : undefined) ?? '';
    if (!academicYearId) {
      throw new BadRequestException({ code: 'ACADEMIC_YEAR_REQUIRED', message: 'academicYearId is required: the school has no current academic year.', meta: {} });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // gsi2pk is the bare student id, shared across tenants: filter by tenant (CORE-1.B07).
    const result = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
      client,
      'GSI2',
      studentId,
      `SEC_ENROLL#${academicYearId}#`,
      'begins_with',
      'isActive = :isActive AND tenantId = :tenantId',
      { ':isActive': true, ':tenantId': context.tenantId },
      undefined,
      100,
    );

    this.logger.debug(`getStudentSections: enrollmentsFound=${result.items.length}, studentId=${studentId}, academicYearId=${academicYearId}`);

    // Resolve section details in parallel for each enrollment.
    // Primary source: CourseSection entity (live data).
    // Fallback: denormalized fields on SectionEnrollment (snapshot at enrollment time).
    const sections = await Promise.all(
      result.items.map(async (e) => {
        try {
          const entityKey = EntityKeyBuilder.section(e.schoolId, e.sectionId);
          const section = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, entityKey);
          if (!section) {
            this.logger.debug(
              `Section entity not found for key ${entityKey} (schoolId=${e.schoolId}, sectionId=${e.sectionId}). Using enrollment fallback.`,
            );
          }
          return section ?? undefined;
        } catch (err: any) {
          this.logger.warn(
            `Failed to resolve section ${e.sectionId} (schoolId=${e.schoolId}): ${err.message}`,
          );
          return undefined;
        }
      }),
    );

    // R4B-11: a legacy single period means every school day, so those classrooms need their school's week.
    const weeks = new Map<string, number[] | undefined>();
    await Promise.all(
      [...new Set(sections.filter((sec): sec is CourseSection => !!sec && needsSchoolDays([sec])).map((sec) => sec.schoolId))].map(async (sid) => {
        try {
          weeks.set(sid, await this.sectionRules.schoolDays(sid, context));
        } catch (err) {
          this.logger.warn(`getStudentSections: school week unavailable; legacy meetings omitted (${err instanceof Error ? err.message : String(err)})`);
        }
      }),
    );

    const enriched = result.items.map((e, i) => {
      const section = sections[i];
      const room = section ? section.roomNumber || section.locationRoomNumber : undefined;
      const meetings = section ? sectionMeetings(section, weeks.get(section.schoolId) ?? []) : undefined;
      const periodId = meetings?.[0]?.classPeriodId ?? section?.classPeriodId;
      return {
        studentId: e.studentId,
        ...(e.rollNumber && { rollNumber: e.rollNumber }),
        studentName: e.studentName,
        studentNumber: e.studentNumber,
        currentGradeLevel: e.currentGradeLevel,
        sectionId: e.sectionId,
        enrolledAt: e.enrolledAt,
        enrolledBy: e.enrolledBy,
        courseId: e.courseId,
        courseCode: e.courseCode,
        courseName: section?.courseName || e.courseName,
        sectionName: section
          ? section.sectionName || `Section ${section.sectionNumber}`
          : e.sectionNumber ? `Section ${e.sectionNumber}` : undefined,
        teacherName: section?.primaryTeacherName,
        roomNumber: room,
        ...(room && { room }),
        ...(meetings && { meetings }),
        ...(periodId && { periodId }),
      };
    });

    this.logger.debug(`getStudentSections: enriched, resultCount=${enriched.length}, studentId=${studentId}`);
    return enriched;
  }
}
