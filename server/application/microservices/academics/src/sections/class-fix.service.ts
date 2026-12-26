/**
 * The two fixes behind the Classes "To fix" sheet.
 *
 * A class move ends every classroom membership the student has in one class (a
 * grade and section letter) and joins every classroom of another, in one
 * transaction. A grade correction changes the grade on the student record and
 * on the year's enrollment together.
 *
 * Each transaction carries a `CLASSFIX#` item for its `requestId`, so a repeat
 * returns the first answer and writes nothing. Behind `acadClassFix`.
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, localIsoDate, queryEveryPage, decodeKey } from '@app/common-utils';
import {
  isGradeInList,
  type ClassMoveDto,
  type ClassMoveResult,
  type GradeCorrectionDto,
  type GradeCorrectionResult,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Course, CourseSection } from '../common/entities/course.entity';
import { createSectionEnrollmentEntity, sectionEnrollmentKey, type SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { assertSectionOpen, sectionLockEnforced, SECTION_OPEN } from '../common/section-state';
import { SectionRulesService } from './section-rules.service';
import { needsSchoolDays, rosterConflict } from './roster-checks';
import { associationCoversDate } from './roster-as-of';
import { gradeOf, sectionLetter } from './class-teachers';
import { endSectionAssociationItems, type TransactItem } from './section-association-end';

/** A DynamoDB transaction takes 100 items: two per classroom left or joined, and a few for the rest. */
export const CLASS_FIX_MAX_CLASSROOMS = 45;
const MAX_DAYS_AHEAD = 31;
const ENROLLED = ['enrolled', 'active', 'pending'];

type Student = { firstName?: string; lastName?: string; status?: string; studentNumber?: string; currentGradeLevel?: string; primarySchoolId?: string; version?: number };
type YearEnrollment = { status?: string; gradeLevel?: string; version?: number };

interface RequestItem<R> {
  tenantId: string;
  entityKey: string;
  entityType: 'CLASS_FIX';
  bodyHash: string;
  result: R;
  createdAt: string;
  createdBy: string;
}

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

@Injectable()
export class ClassFixService {
  private readonly logger = new Logger(ClassFixService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly sectionRules: SectionRulesService,
    private readonly audit: AcademicAuditService,
    private readonly events: AcademicsEventsService,
  ) {}

  async moveClass(schoolId: string, studentId: string, dto: ClassMoveDto, context: RequestContext): Promise<ClassMoveResult> {
    const { client, scope } = await this.open(schoolId, studentId, context);
    const request = this.request(context, schoolId, dto.requestId, [studentId, dto.academicYearId, dto.fromSectionId, dto.toSectionId, dto.effectiveDate ?? null]);
    const seen = await this.answered<ClassMoveResult>(client, context, request);
    if (seen) return seen;

    const [rooms, student, enrollment, current] = await Promise.all([
      this.sectionRules.yearSections(client, context, schoolId, dto.academicYearId),
      this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true),
      this.dynamoDBClient.getItem<YearEnrollment>(client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, dto.academicYearId, studentId), true),
      this.memberships(client, context, schoolId, studentId, dto.academicYearId),
    ]);
    if (!student) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: `Student ${studentId} not found` });
    this.assertEnrolled(student, enrollment);

    const courses = new Map<string, Course>();
    await Promise.all([...new Set(rooms.map((s) => s.courseId!))].map(async (courseId) => {
      const course = await this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, courseId));
      if (course) courses.set(courseId, course);
    }));
    const classOf = (s: CourseSection) => {
      const grade = gradeOf(s, courses.get(s.courseId!)?.gradeLevels ?? []);
      return grade ? `${grade}|${sectionLetter(s.sectionNumber ?? '', grade, s.courseName)}` : `?|${s.sectionId}`;
    };
    const room = (sectionId: string) => {
      const found = rooms.find((s) => s.sectionId === sectionId);
      if (!found) throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found`, meta: { sectionId } });
      return found;
    };
    const fromClass = classOf(room(dto.fromSectionId));
    const toClass = classOf(room(dto.toSectionId));
    if (fromClass === toClass) {
      throw new BadRequestException({ code: 'CLASS_MOVE_SAME_CLASS', message: 'Both classrooms belong to the same class.' });
    }

    const held = new Set(current.map((m) => m.sectionId));
    if (!held.has(dto.fromSectionId)) {
      throw new ConflictException({ code: 'CLASS_MOVE_NOT_IN_CLASS', message: 'The student is no longer in that class.', meta: { fromSectionId: dto.fromSectionId } });
    }
    const byId = new Map(rooms.map((s) => [s.sectionId, s]));
    const leaving = current.filter((m) => { const s = byId.get(m.sectionId); return !!s && classOf(s) === fromClass; });
    const joining = rooms.filter((s) => classOf(s) === toClass && s.status !== 'closed' && !held.has(s.sectionId));
    if (joining.length === 0) {
      throw new BadRequestException({ code: 'CLASS_MOVE_NO_CLASSROOMS', message: 'That class has no open classroom to join.' });
    }
    if (leaving.length + joining.length > CLASS_FIX_MAX_CLASSROOMS) {
      throw new ConflictException({ code: 'CLASS_TOO_MANY_SUBJECTS', message: 'Too many classrooms to move in one save.' });
    }
    if ([...leaving, ...joining].some((s) => !this.dataScopeService.isSectionInScope(scope, s.sectionId))) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to move students between these classes' });
    }
    for (const s of leaving) await assertSectionOpen(this.dynamoDBClient, context, schoolId, s.sectionId, 'class-move', byId.get(s.sectionId));
    for (const s of joining) await assertSectionOpen(this.dynamoDBClient, context, schoolId, s.sectionId, 'class-move', s);

    for (const s of joining) {
      const grades = courses.get(s.courseId!)?.gradeLevels ?? [];
      if (grades.length && !(student.currentGradeLevel && isGradeInList(student.currentGradeLevel, grades))) {
        throw new BadRequestException({
          code: 'SECTION_STUDENT_GRADE_NOT_IN_COURSE',
          message: `${s.courseName ?? 'A course'} in that class is not for the student's grade.`,
          meta: { sectionId: s.sectionId, studentGrade: student.currentGradeLevel, courseGrades: grades },
        });
      }
      if (s.currentEnrollment >= s.maxEnrollment) throw this.full(s.sectionId);
    }
    const left = new Set(leaving.map((m) => m.sectionId));
    const kept = current.filter((m) => !left.has(m.sectionId)).map((m) => byId.get(m.sectionId)).filter((s): s is CourseSection => !!s);
    const schoolDays = needsSchoolDays([...kept, ...joining]) ? await this.sectionRules.schoolDays(schoolId, context) : [];
    const times = (await this.sectionRules.periodDetails(schoolId, context)).times;
    joining.forEach((s, i) => {
      const conflict = rosterConflict(s, [...kept, ...joining.slice(0, i)], schoolDays, times);
      if (conflict) throw new ConflictException(conflict);
    });

    const effectiveDate = await this.firstDay(schoolId, dto, context);
    if (leaving.some((m) => (m.beginDate ?? m.enrolledAt).slice(0, 10) > effectiveDate)) {
      throw new BadRequestException({ code: 'CLASS_MOVE_DATE_INVALID', message: 'The first day is before the student joined the class they are leaving.', meta: { effectiveDate } });
    }

    const earlier = await Promise.all(joining.map((s) =>
      this.dynamoDBClient.getItem<SectionEnrollment>(client, context.tenantId, sectionEnrollmentKey(schoolId, s.sectionId, studentId), true)));
    const restored = earlier.map((row) => this.reopens(row, effectiveDate));

    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const lock = await sectionLockEnforced(context.tenantId);
    const result: ClassMoveResult = {
      effectiveDate,
      ended: leaving.map((m) => m.sectionId),
      joined: joining.map((s) => s.sectionId),
    };
    const studentName = student.firstName && student.lastName ? `${student.firstName} ${student.lastName}` : undefined;
    const ends = leaving.flatMap((m) =>
      endSectionAssociationItems(table, context, schoolId, m.sectionId, studentId, { endDate: effectiveDate, reason: 'moved', now, lock }));
    const joins: TransactItem[] = joining.flatMap((s, i) => [
      restored[i]
        ? {
            Update: {
              TableName: table,
              Key: { tenantId: context.tenantId, entityKey: sectionEnrollmentKey(schoolId, s.sectionId, studentId) },
              UpdateExpression: 'SET isActive = :true, currentGradeLevel = :grade, updatedAt = :now, updatedBy = :by REMOVE droppedAt, droppedBy, dropReason, endDate',
              ConditionExpression: 'isActive = :false AND endDate = :seen',
              ExpressionAttributeValues: { ':true': true, ':false': false, ':grade': student.currentGradeLevel ?? null, ':now': now, ':by': context.userId, ':seen': earlier[i]!.endDate },
            },
          }
        : {
            Put: {
              TableName: table,
              Item: {
                ...createSectionEnrollmentEntity(context.tenantId, schoolId, s.sectionId, studentId, {
                  courseId: s.courseId!,
                  academicYearId: s.academicYearId,
                  courseCode: s.courseCode,
                  courseName: s.courseName,
                  sectionNumber: s.sectionNumber,
                  studentName,
                  studentNumber: student.studentNumber,
                  currentGradeLevel: student.currentGradeLevel,
                  enrolledBy: context.userId,
                }),
                beginDate: effectiveDate,
              },
              ConditionExpression: 'attribute_not_exists(entityKey) OR isActive = :false',
              ExpressionAttributeValues: { ':false': false },
            },
          },
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, s.sectionId) },
          UpdateExpression: 'SET currentEnrollment = currentEnrollment + :inc, updatedAt = :updatedAt',
          ConditionExpression: `currentEnrollment < maxEnrollment AND isActive = :true${lock ? ` AND ${SECTION_OPEN.condition}` : ''}`,
          ...(lock && { ExpressionAttributeNames: { ...SECTION_OPEN.names } }),
          ExpressionAttributeValues: { ':inc': 1, ':updatedAt': now, ':true': true, ...(lock && SECTION_OPEN.values) },
        },
      },
    ]);

    try {
      await this.audit.commit(client, context, [
        this.requestPut(context, request, result, now),
        {
          ConditionCheck: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.enrollment(schoolId, dto.academicYearId, studentId) },
            ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(#status) OR #status IN (:enrolled, :active, :pending))',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':enrolled': 'enrolled', ':active': 'active', ':pending': 'pending' },
          },
        },
        ...ends,
        ...joins,
      ], [{
        schoolId,
        action: 'SECTION_STUDENT_CLASS_MOVED',
        target: { type: 'StudentSectionAssociation', id: sectionEnrollmentKey(schoolId, dto.fromSectionId, studentId) },
        before: { sectionIds: result.ended },
        after: { sectionIds: result.joined, effectiveDate },
      }]);
    } catch (error) {
      // The request item and the enrollment check come first, then two items per classroom; the second of a join is its counter.
      const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      const filled = joining.find((_, i) => reasons?.[2 + ends.length + i * 2 + 1]?.Code === 'ConditionalCheckFailed');
      if (filled) throw this.full(filled.sectionId);
      return this.lost<ClassMoveResult>(client, context, request, error, 'The class changed meanwhile; reload and try again');
    }
    this.logger.log(`class-move school=${schoolId}: left ${result.ended.length}, joined ${result.joined.length}`);
    return result;
  }

  async correctGrade(schoolId: string, studentId: string, dto: GradeCorrectionDto, context: RequestContext): Promise<GradeCorrectionResult> {
    const { client } = await this.open(schoolId, studentId, context);
    const request = this.request(context, schoolId, dto.requestId, [studentId, dto.academicYearId, dto.gradeLevel, dto.expectedGradeLevel]);
    const seen = await this.answered<GradeCorrectionResult>(client, context, request);
    if (seen) return seen;

    const studentKey = EntityKeyBuilder.student(studentId);
    const enrollmentKey = EntityKeyBuilder.enrollment(schoolId, dto.academicYearId, studentId);
    const identity = { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId };
    const [student, enrollment, years, school, current] = await Promise.all([
      this.dynamoDBClient.getItem<Student>(client, context.tenantId, studentKey, true),
      this.dynamoDBClient.getItem<YearEnrollment>(client, context.tenantId, enrollmentKey, true),
      this.identityClient.getAcademicYears(schoolId, identity),
      this.identityClient.getSchool(schoolId, context),
      this.memberships(client, context, schoolId, studentId, dto.academicYearId),
    ]);
    if (!student) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: `Student ${studentId} not found` });
    this.assertEnrolled(student, enrollment);
    // The student record holds today's grade, so an earlier or later year's grade must not reach it.
    if (years.find((y) => y.yearId === dto.academicYearId)?.status !== 'active') {
      throw new ConflictException({ code: 'GRADE_CORRECTION_NOT_CURRENT_YEAR', message: 'Only the current school year can be corrected here.' });
    }
    const shown = student.currentGradeLevel ?? enrollment!.gradeLevel ?? '';
    if (shown !== dto.expectedGradeLevel) {
      throw new ConflictException({ code: 'GRADE_CHANGED', message: 'The grade changed meanwhile; reload and try again', meta: { gradeLevel: shown } });
    }
    const offered = school.enabledGradeLevels ?? [];
    if (offered.length && !isGradeInList(dto.gradeLevel, offered)) {
      throw new BadRequestException({ code: 'GRADE_NOT_OFFERED', message: 'The school does not offer that grade.', meta: { gradeLevel: dto.gradeLevel } });
    }
    if (current.length > CLASS_FIX_MAX_CLASSROOMS * 2) {
      throw new ConflictException({ code: 'CLASS_TOO_MANY_SUBJECTS', message: 'Too many classrooms to change in one save.' });
    }

    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const result: GradeCorrectionResult = { gradeLevel: dto.gradeLevel, previousGradeLevel: shown };
    const versioned = (entityKey: string, set: string, values: Record<string, unknown>, version: number | undefined): TransactItem => ({
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: `SET ${set}, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :one`,
        ConditionExpression: version === undefined ? 'attribute_exists(entityKey) AND attribute_not_exists(#version)' : '#version = :read',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ...values, ':now': now, ':by': context.userId, ':zero': 0, ':one': 1, ...(version !== undefined && { ':read': version }) },
      },
    });

    try {
      await this.audit.commit(client, context, [
        this.requestPut(context, request, result, now),
        versioned(studentKey, 'currentGradeLevel = :grade', { ':grade': dto.gradeLevel }, student.version),
        versioned(enrollmentKey, 'gradeLevel = :grade, gsi1sk = :sort', { ':grade': dto.gradeLevel, ':sort': `ENROLLMENT#${dto.academicYearId}#${dto.gradeLevel}` }, enrollment!.version),
        ...current.map((m): TransactItem => ({
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: sectionEnrollmentKey(schoolId, m.sectionId, studentId) },
            UpdateExpression: 'SET currentGradeLevel = :grade, updatedAt = :now, updatedBy = :by',
            ConditionExpression: 'isActive = :true',
            ExpressionAttributeValues: { ':grade': dto.gradeLevel, ':now': now, ':by': context.userId, ':true': true },
          },
        })),
      ], [{
        schoolId,
        action: 'STUDENT_GRADE_CORRECTED',
        target: { type: 'StudentSchoolAssociation', id: enrollmentKey },
        before: { studentGradeLevel: student.currentGradeLevel, enrollmentGradeLevel: enrollment!.gradeLevel },
        after: { gradeLevel: dto.gradeLevel },
      }]);
    } catch (error) {
      return this.lost<GradeCorrectionResult>(client, context, request, error, 'The student changed meanwhile; reload and try again');
    }
    this.events.publishStudentUpdated(context.tenantId, studentId, schoolId, ['currentGradeLevel'])
      .catch((e) => this.logger.error('Failed to publish StudentUpdated event', e));
    return result;
  }

  /**
   * What to do with a row left from an earlier stay in a classroom being
   * joined. True: the student is still in it up to the first day (a move being
   * undone), so it is reopened and keeps its begin date. False: no row, or one
   * that covers no day, so it can be written over. A stay that ended earlier
   * cannot be written over without losing it, so the move is refused.
   */
  private reopens(row: SectionEnrollment | null | undefined, effectiveDate: string): boolean {
    if (!row || row.isActive) return false;
    const began = (row.beginDate ?? row.enrolledAt).slice(0, 10);
    if (!associationCoversDate(row, began)) return false;
    if (row.dropReason === 'moved' && row.endDate && row.endDate >= effectiveDate) return true;
    const endDate = (row.endDate ?? row.droppedAt)?.slice(0, 10);
    throw new ConflictException({
      code: 'SECTION_BEGIN_DATE_INVALID',
      message: `The student was already in that class until ${endDate}.`,
      meta: { sectionId: row.sectionId, beginDate: effectiveDate, endDate },
    });
  }

  private async open(schoolId: string, studentId: string, context: RequestContext) {
    if (!(await academicFlagOn('acadClassFix', context.tenantId))) {
      throw new NotFoundException({ code: 'CLASS_FIX_DISABLED', message: 'Not found' });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_OUT_OF_SCOPE', message: 'You do not have access to this student' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return { client, scope };
  }

  private request(context: RequestContext, schoolId: string, requestId: string, body: unknown[]) {
    return {
      key: `CLASSFIX#${schoolId}#${requestId}`,
      bodyHash: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
      tenantId: context.tenantId,
    };
  }

  private async answered<R>(client: DynamoDBDocumentClient, context: RequestContext, request: { key: string; bodyHash: string }): Promise<R | undefined> {
    const item = await this.dynamoDBClient.getItem<RequestItem<R>>(client, context.tenantId, request.key, true);
    if (!item) return undefined;
    if (item.bodyHash !== request.bodyHash) {
      throw new ConflictException({ code: 'REQUEST_ID_REUSED', message: 'This requestId was already used for a different change.' });
    }
    return item.result;
  }

  private requestPut<R>(context: RequestContext, request: { key: string; bodyHash: string }, result: R, now: string): TransactItem {
    const item: RequestItem<R> = {
      tenantId: context.tenantId, entityKey: request.key, entityType: 'CLASS_FIX',
      bodyHash: request.bodyHash, result, createdAt: now, createdBy: context.userId,
    };
    return { Put: { TableName: this.dynamoDBClient.getTableName(), Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' } };
  }

  /** A cancelled transaction: the same request may have won, else something it read has changed. */
  private async lost<R>(client: DynamoDBDocumentClient, context: RequestContext, request: { key: string; bodyHash: string }, error: unknown, message: string): Promise<R> {
    if ((error as { name?: string })?.name !== 'TransactionCanceledException') throw error;
    const won = await this.answered<R>(client, context, request);
    if (won) return won;
    throw new ConflictException({ code: 'CLASS_FIX_CHANGED', message });
  }

  private full(sectionId: string) {
    return new ConflictException({ code: 'SECTION_AT_CAPACITY', message: 'A classroom in that class is full.', meta: { sectionId } });
  }

  private assertEnrolled(student: Student, enrollment: YearEnrollment | null | undefined): void {
    if (student.status === 'inactive' || student.status === 'withdrawn') {
      throw new BadRequestException({ code: 'STUDENT_NOT_ACTIVE', message: `The student is ${student.status}.` });
    }
    if (!enrollment || (enrollment.status && !ENROLLED.includes(enrollment.status))) {
      throw new BadRequestException({ code: 'STUDENT_NOT_ENROLLED_FOR_YEAR', message: 'The student has no active enrollment for this year.' });
    }
  }

  /** The student's active memberships of one year at this school. */
  private async memberships(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, studentId: string, academicYearId: string): Promise<SectionEnrollment[]> {
    // gsi2pk is the bare student id, shared across tenants: filter by tenant (CORE-1.B07).
    return queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI2', studentId, `SEC_ENROLL#${academicYearId}#`, 'begins_with',
        'isActive = :isActive AND tenantId = :tenantId AND schoolId = :schoolId',
        { ':isActive': true, ':tenantId': context.tenantId, ':schoolId': schoolId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  /** The asked day, today or up to a month ahead; else the school's next school day. */
  private async firstDay(schoolId: string, dto: ClassMoveDto, context: RequestContext): Promise<string> {
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context));
    const last = addDays(today, MAX_DAYS_AHEAD);
    if (dto.effectiveDate) {
      if (dto.effectiveDate < today || dto.effectiveDate > last) {
        throw new BadRequestException({ code: 'CLASS_MOVE_DATE_INVALID', message: `The first day can be from today to ${last}.`, meta: { effectiveDate: dto.effectiveDate } });
      }
      return dto.effectiveDate;
    }
    const [week, calendar] = await Promise.all([
      this.sectionRules.schoolDays(schoolId, context),
      this.identityClient.listCalendarDates(schoolId, { academicYearId: dto.academicYearId, startDate: addDays(today, 1), endDate: last, limit: 100 }, context),
    ]);
    const rows = new Map(calendar.items.map((d) => [d.date, d]));
    for (let date = addDays(today, 1); date <= last; date = addDays(date, 1)) {
      const row = rows.get(date);
      if (row ? row.isInstructionalDay : week.includes(new Date(`${date}T00:00:00Z`).getUTCDay())) return date;
    }
    throw new BadRequestException({ code: 'CLASS_MOVE_DATE_INVALID', message: 'No school day in the next month; send the first day.' });
  }
}
