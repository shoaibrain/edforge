/**
 * Enrollment Service - Student enrollment management
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { HttpClientService } from '@app/http-client';
import { PlatformStudentCapReader, StudentCapGate } from '@app/auth';
import { FinanceWebhooks } from './finance-webhooks';
import {
  Enrollment,
  createEnrollmentEntity,
} from '../common/entities/enrollment.entity';
import { Student } from '../common/entities/student.entity';
import { studentMatchesSearch } from '../students/student-search';
import { 
  EntityKeyBuilder, 
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateEnrollmentDto,
  UpdateEnrollmentDto,
  WithdrawStudentDto,
  TransferStudentDto,
  ReEnrollStudentDto,
  MarkNoShowDto,
  MovementDto,
  MovementsQueryDto,
  MovementsResponseDto,
  MOVEMENTS_MAX_DAYS,
  RE_ENROLLABLE_STUDENT_STATUSES,
  EnrollmentResponseDto,
  EnrollmentSummaryDto,
  csvCell,
} from '@aibrains/shared-types';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { AcademicYearResponse } from '../common/services/identity-client.service';
import {
  enrollmentEntityToDto,
  withoutStaffNotes,
  transferDtoToTransferData,
} from '../common/mappers';
import { validateTransition } from '../common/utils/enrollment-state-machine';
import { clampLimit, decodeKey, encodeKey, flag, gsiItemKey, gsiKeyNames, matchesSearch, queryEveryPage, queryMatches, recordCoreMetric, searchTerm, versionConflictOr, versionGuard, versionGuardIfOn, withGuard, asked } from '@app/common-utils';
import { accessExpiryItem, transferAccessItems } from '../students/portal-access-lifecycle';
import { readYearEnrollments, summariseEnrollments } from './enrollment-counts';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import type { AcademicAuditEvent } from '@app/common-utils';
import { checkedExitType, exitTypeEntry } from './exit-reasons';
import { createHash } from 'crypto';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { transferCertificateConflict, transferCertificateWrite } from './transfer-certificate';
import { DocVerifyIndexService } from '../issued-documents/doc-verify-index.service';
import { retireLeavingCertificate } from '../issued-documents/issued-documents.service';
import { StudentDuesReader, transferCertificateDues } from './transfer-certificate-dues';
import { YEAR_END_EXIT_TYPE, exitAssociation, exitAuditEvent } from './exit-association';
import { endStudentSectionAssociations } from '../sections/section-association-end';
import { schoolDay } from '../common/services/school-day';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** ACAD-10.B01 — the audit event of a StudentSchoolAssociation begun at the school (enroll and import). */
function enrolledEvent(enrollment: Enrollment): AcademicAuditEvent {
  return {
    schoolId: enrollment.schoolId,
    action: 'STUDENT_ENROLLED',
    target: { type: 'StudentSchoolAssociation', id: enrollment.entityKey },
    after: { status: enrollment.status, gradeLevel: enrollment.gradeLevel, entryDate: enrollment.entryDate, enrollmentType: enrollment.enrollmentType },
  };
}

/** The association changed between the read and the exit's write. */
function exitConflict(error: unknown): ConflictException | undefined {
  if ((error as { name?: string })?.name !== 'TransactionCanceledException') return undefined;
  const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? [];
  if (reasons[1]?.Code === 'ConditionalCheckFailed' && reasons[0]?.Code !== 'ConditionalCheckFailed') return undefined;
  return new ConflictException({ code: 'ENROLLMENT_CHANGED', message: 'The enrollment changed meanwhile; reload and try again' });
}

/**
 * The re-enroll transaction's conflicts, from the position of its first item:
 * the new association already exists (a concurrent re-enroll or enrollment),
 * or the student's status changed since it was read.
 */
export function reEnrollConflict(error: unknown, first: number, studentId: string): ConflictException | undefined {
  const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (cancelled?.name !== 'TransactionCanceledException') return undefined;
  const failed = (i: number) => cancelled.CancellationReasons?.[first + i]?.Code === 'ConditionalCheckFailed';
  if (failed(0)) return new ConflictException({ code: 'REENROLL_SAME_YEAR', message: 'The student was enrolled for this year meanwhile', meta: { studentId } });
  if (failed(1)) return new ConflictException({ code: 'STUDENT_CHANGED', message: 'The student record changed meanwhile; read it again and retry', meta: { studentId } });
  return undefined;
}

/** W1C-2.5 (#1554) — one association the year-end close would graduate (a dry run). */
export interface CloseYearOutcome {
  enrollmentId: string;
  studentId: string;
  studentName?: string;
  gradeLevel?: string;
  status: 'graduated';
  promotionDecision?: string;
}

/** A dry run counts what it would close in `closed` and lists it in `outcomes`. */
export interface CloseYearResult {
  closed: number;
  alreadyClosed: number;
  errors: number;
  undecided?: number;
  dryRun?: true;
  outcomes?: CloseYearOutcome[];
  /** B2 / CF-07: true when identity recorded enrollmentsClosedAt, false if stamping failed. */
  yearCloseStamped?: boolean;
  /** B2 / CF-07: operator-visible warning when yearCloseStamped is false. */
  yearCloseStampWarning?: string;
}

const MAIN_SCHOOL_LIVE_STATUSES: ReadonlySet<string> = new Set(['enrolled', 'active', 'suspended']);

@Injectable()
export class EnrollmentService {
  private readonly logger = new Logger(EnrollmentService.name);
  /** CORE-3.B06 — finance billing webhooks, queued or inline by flag (finance-webhooks.ts). */
  financeWebhooks: FinanceWebhooks;
  private readonly studentCap: StudentCapGate;
  private readonly duesReader: StudentDuesReader;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly eventsService: AcademicsEventsService,
    httpClient: HttpClientService,
    @Optional() private readonly audit?: AcademicAuditService,
    @Optional() private readonly identityRows?: TenantMetadataReaderService,
  ) {
    this.financeWebhooks = new FinanceWebhooks(httpClient);
    this.duesReader = new StudentDuesReader(httpClient);
    this.studentCap = new StudentCapGate(new PlatformStudentCapReader((tenantId, bearer) => dynamoDBClient.getClient(tenantId, bearer)), 'StudentCap');
    this.logger.log({
      action: 'enrollment_service.init',
      financeServiceUrl: process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010',
      internalApiKeyConfigured: !!process.env.INTERNAL_API_KEY,
    });
  }

  /**
   * #1958 — refuses a new active student past the plan's active-student cap
   * (403 PLAN_STUDENT_CAP, the import check's gate). No cap, no snapshot, no
   * plan row or a failed read allows.
   */
  async assertStudentRoom(context: RequestContext, adding = 1): Promise<void> {
    await this.studentCap.check(context.tenantId, context.jwtToken, adding);
  }

  /**
   * Create a new enrollment
   */
  /**
   * Enrolling moves the student to the school, so a student who is at another
   * school needs the caller to hold the same right there. A returning leaver
   * of this school is allowed, as on re-enrolment.
   */
  private async assertMayTakeStudent(student: Student, schoolId: string, scope: DataScope, context: RequestContext): Promise<void> {
    const home = student.primarySchoolId;
    if (!home || home === schoolId || context.role === 'TenantAdmin') return;
    if ((RE_ENROLLABLE_STUDENT_STATUSES as readonly string[]).includes(student.status) && await this.dataScopeService.checkStudentInScope(scope, student.studentId, context)) return;
    const atHome = asked(await this.identityClient.checkPermission(context.userId, 'enrollment', 'create', home, context));
    if (!atHome.allowed) throw new NotFoundException('Student not found');
  }

  async createEnrollment(
    createEnrollmentDto: CreateEnrollmentDto,
    context: RequestContext
  ): Promise<EnrollmentResponseDto> {
    this.logger.debug(`createEnrollment: entry, studentId=${createEnrollmentDto.studentId}, schoolId=${createEnrollmentDto.schoolId}, yearId=${createEnrollmentDto.academicYearId}, gradeLevel=${createEnrollmentDto.gradeLevel}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    // Write authorization: verify student is in user's data scope (defense-in-depth)
    const scope = await this.dataScopeService.resolveScope(context.userId, createEnrollmentDto.schoolId, context);
    if (!this.dataScopeService.isStudentInScope(scope, createEnrollmentDto.studentId)) {
      throw new ForbiddenException('You do not have access to enroll this student');
    }

    // Verify student exists
    const student = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(createEnrollmentDto.studentId)
    );

    if (!student) {
      throw new NotFoundException('Student not found');
    }
    await this.assertMayTakeStudent(student, createEnrollmentDto.schoolId, scope, context);

    // Check for existing active enrollment in the same year
    const existingEnrollment = await this.dynamoDBClient.getItem<Enrollment>(
      client,
      context.tenantId,
      EntityKeyBuilder.enrollment(
        createEnrollmentDto.schoolId,
        createEnrollmentDto.academicYearId,
        createEnrollmentDto.studentId
      )
    );

    if (existingEnrollment) {
      this.logger.debug(`createEnrollment: existing enrollment found with status=${existingEnrollment.status}`);
      if (existingEnrollment.status === 'enrolled') {
        throw new ConflictException('Student already enrolled in this school for this academic year');
      }
      // Guard: withdrawn/transferred/graduated enrollment exists at the same SK.
      // Re-enrollment same year requires a different entry date (Ed-Fi composite key).
      // Since our SK is schoolId+yearId+studentId (not entryDate), we can't create a second enrollment.
      throw new ConflictException(
        `A ${existingEnrollment.status} enrollment already exists for this student/school/year. ` +
        `Re-enrollment in the same academic year is not supported in the current data model.`
      );
    }

    const { enrollment, year, entryDate, enrollmentId } = await this.buildEnrollment(createEnrollmentDto, student, client, context, now);

    try {
      await this.auditService().put(client, context, enrollment, 'attribute_not_exists(entityKey)', enrolledEvent(enrollment));
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException('Student already enrolled in this school for this academic year');
      }
      throw err;
    }

    // Transition student to active status and set enrollment date
    // Build update expression dynamically based on what needs to change
    const updateParts: string[] = [
      'currentGradeLevel = :gradeLevel',
      'updatedAt = :updatedAt',
      'updatedBy = :updatedBy',
    ];
    const updateValues: Record<string, any> = {
      ':gradeLevel': createEnrollmentDto.gradeLevel,
      ':updatedAt': now,
      ':updatedBy': context.userId,
    };

    // Always set enrollment date from the entry date
    updateParts.push('enrollmentDate = :enrollmentDate');
    updateValues[':enrollmentDate'] = entryDate;

    // Transition status to active if student is pending (or not already active)
    if (student.status !== 'active') {
      updateParts.push('#status = :status');
      updateValues[':status'] = 'active';
    }

    // Update primary school if needed
    // The school roster (GSI1) follows the student's school.
    if (student.primarySchoolId !== createEnrollmentDto.schoolId) {
      updateParts.push('primarySchoolId = :schoolId', 'gsi1pk = :gsi1pk');
      updateValues[':schoolId'] = createEnrollmentDto.schoolId;
      updateValues[':gsi1pk'] = GSIKeyBuilder.schoolScope(context.tenantId, createEnrollmentDto.schoolId);
    }

    updateParts.push('#version = if_not_exists(#version, :zero) + :inc');
    updateValues[':zero'] = 0;
    updateValues[':inc'] = 1;

    const expressionAttributeNames: Record<string, string> = { '#version': 'version' };
    if (student.status !== 'active') {
      expressionAttributeNames['#status'] = 'status';
    }

    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.student(createEnrollmentDto.studentId),
      `SET ${updateParts.join(', ')}`,
      updateValues,
      undefined, // conditionExpression
      expressionAttributeNames,
    );

    this.logger.log(`Enrollment created: ${enrollmentId} for student ${createEnrollmentDto.studentId}, status=${student.status !== 'active' ? 'pending→active' : 'active(unchanged)'}`);

    // Fire-and-forget event
    this.eventsService.publishEnrollmentCompleted(
      context.tenantId,
      enrollmentId,
      createEnrollmentDto.studentId,
      createEnrollmentDto.schoolId,
      createEnrollmentDto.academicYearId,
      createEnrollmentDto.gradeLevel,
    ).catch(err => this.logger.error(`Failed to publish EnrollmentCompleted event: ${err.message}`, err.stack));

    // Notify finance for billing setup, queued for retried delivery.
    await this.financeWebhooks.send(
      'enrollment-completed',
      {
        tenantId: context.tenantId,
        studentId: createEnrollmentDto.studentId,
        schoolId: createEnrollmentDto.schoolId,
        academicYearId: createEnrollmentDto.academicYearId,
        gradeLevel: createEnrollmentDto.gradeLevel,
        enrollmentId,
        enrollmentType: createEnrollmentDto.enrollmentType || 'new',
        entrySource: createEnrollmentDto.enrollmentType === 'transfer' ? 'transfer' : 'admission',
        enrollmentDate: entryDate,
        studentName: `${student.firstName} ${student.lastName}`.trim(),
        termStartDate: year.startDate,
        termEndDate: year.endDate,
      },
      context,
      { tenantId: context.tenantId, studentId: createEnrollmentDto.studentId, schoolId: createEnrollmentDto.schoolId, enrollmentId },
    );

    await this.retireCertificate(createEnrollmentDto.schoolId, createEnrollmentDto.studentId, context);

    // Audit trail
    this.appendAuditEntry(
      client, context.tenantId, enrollment.entityKey, 'CREATED',
      { enrollmentType: createEnrollmentDto.enrollmentType, gradeLevel: createEnrollmentDto.gradeLevel },
      context,
    ).catch(() => {});

    return this.toEnrollmentResponse(enrollment);
  }

  /**
   * ACAD-5.B04 (#1258.1, ADR-08) — what re-enrolling a returning student
   * writes: a new StudentSchoolAssociation for the year on the same Student
   * (never a new record), the student back to active at this school, and the
   * audit event. Only a student who left may re-enroll; the year must have no
   * association yet, since the association key is school, year and student.
   * The caller commits `items` with `event` in one transaction (ADR-07), then
   * runs `finish` for the events and the finance notice.
   */
  async planReEnroll(
    client: DynamoDBDocumentClient,
    schoolId: string,
    academicYearId: string,
    studentId: string,
    dto: ReEnrollStudentDto,
    context: RequestContext,
    now: string,
    ids: { enrollmentId?: string; mutationId?: string; emisStudentId?: string } = {},
  ): Promise<{ items: TransactItem[]; event: AcademicAuditEvent; enrollment: Enrollment; student: Student; finish: () => Promise<void> }> {
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    // CORE-2.B01 — a school scope says nothing about the student: only a leaver of this school (now or before) comes back here.
    if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_OTHER_SCHOOL', message: 'This student belongs to another school', meta: { studentId } });
    }
    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found', meta: { studentId } });
    if (student.mergedIntoStudentId) {
      throw new ConflictException({
        code: 'STUDENT_ALREADY_MERGED',
        message: 'This record was merged into another one; re-enroll that record',
        meta: { studentId, mergedIntoStudentId: student.mergedIntoStudentId },
      });
    }
    if (ids.emisStudentId && student.emisStudentId && student.emisStudentId !== ids.emisStudentId) {
      throw new ConflictException({ code: 'EMIS_ID_MISMATCH', message: 'The student who left has another EMIS id; check that it is the same child', meta: { studentId } });
    }
    if (!(RE_ENROLLABLE_STUDENT_STATUSES as readonly string[]).includes(student.status)) {
      throw new ConflictException({
        code: 'STUDENT_NOT_LEFT',
        message: `Only a student who left can be re-enrolled; this student is ${student.status}. Enroll them with POST /academics/enrollments.`,
        meta: { studentId, status: student.status },
      });
    }
    const existing = await this.dynamoDBClient.getItem<Enrollment>(
      client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId),
    );
    if (existing) {
      throw new ConflictException({
        code: 'REENROLL_SAME_YEAR',
        message: `The student already has a ${existing.status} enrollment at this school for this academic year; a second one in the same year is not supported`,
        meta: { studentId, academicYearId, status: existing.status },
      });
    }

    const { enrollment, year, entryDate } = await this.buildEnrollment({
      studentId, schoolId, academicYearId, gradeLevel: dto.gradeLevel, enrollmentType: 'returning', enrollmentDate: dto.entryDate,
      previousSchoolName: dto.previousSchoolName, notes: dto.notes, primarySchool: true, fullTimeEquivalency: 1, repeatGradeIndicator: false,
    }, student, client, context, now, ids.enrollmentId);

    const table = this.dynamoDBClient.getTableName();
    const movesSchool = student.primarySchoolId !== schoolId;
    // CORE-13.B02 (DATA-08) — with `versionCheck` on, the student write needs the version read above.
    const guard = await versionGuardIfOn('academics', student);
    // CORE-11.B01 (POL-05) — coming back at another school moves portal access there, as a transfer does.
    const accessMoves = movesSchool && (await flag('academics', 'guardianAccessLifecycle')) === 'on'
      ? await this.transferAccessMoves(client, context.tenantId, student, student.primarySchoolId, schoolId)
      : [];
    // ACAD-6.B07 — a register row's EMIS id is recorded on a leaver who has none (write-once).
    const emis = !student.emisStudentId ? ids.emisStudentId : undefined;
    const items: TransactItem[] = [
      { Put: { TableName: table, Item: enrollment, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
          UpdateExpression: `SET #status = :active, currentGradeLevel = :grade, enrollmentDate = :entryDate, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc${movesSchool ? ', primarySchoolId = :school, gsi1pk = :gsi1pk' : ''}${emis ? ', emisStudentId = :emis, gsi7pk = :gsi7pk, gsi7sk = :gsi7sk' : ''} REMOVE withdrawalDate`,
          ConditionExpression: withGuard(`#status = :observed AND attribute_not_exists(mergedIntoStudentId)${emis ? ' AND attribute_not_exists(emisStudentId)' : ''}`, guard),
          ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
          ExpressionAttributeValues: {
            ':active': 'active', ':grade': dto.gradeLevel, ':entryDate': entryDate, ':now': now, ':by': context.userId, ':observed': student.status,
            ':zero': 0, ':inc': 1, ...guard?.values,
            ...(movesSchool && { ':school': schoolId, ':gsi1pk': GSIKeyBuilder.schoolScope(context.tenantId, schoolId) }),
            ...(emis && { ':emis': emis, ':gsi7pk': GSIKeyBuilder.emisStudent(context.tenantId, emis), ':gsi7sk': `STUDENT#${studentId}` }),
          },
        },
      },
      ...accessMoves,
    ];
    const event: AcademicAuditEvent = {
      schoolId,
      action: 'STUDENT_REENROLLED',
      target: { type: 'Student', id: studentId },
      before: { status: student.status, schoolId: student.primarySchoolId, gradeLevel: student.currentGradeLevel },
      after: { status: 'active', schoolId, gradeLevel: dto.gradeLevel, academicYearId, enrollmentId: enrollment.enrollmentId, entryDate },
      mutationId: ids.mutationId ?? `re-enroll:${studentId}:${schoolId}:${academicYearId}`,
    };
    const finish = () => this.announceEnrollment(enrollment, student, year, context);
    return { items, event, enrollment, student, finish };
  }

  /** After a new association committed outside `createEnrollment`: the event and the finance notice. */
  async announceEnrollment(enrollment: Enrollment, student: Pick<Student, 'firstName' | 'lastName'>, year: AcademicYearResponse, context: RequestContext): Promise<void> {
    const { enrollmentId, studentId, schoolId, academicYearId, gradeLevel } = enrollment;
    this.eventsService.publishEnrollmentCompleted(context.tenantId, enrollmentId, studentId, schoolId, academicYearId, gradeLevel)
      .catch(err => this.logger.error(`Failed to publish EnrollmentCompleted event: ${err.message}`, err.stack));
    await this.retireCertificate(schoolId, studentId, context);
    await this.financeWebhooks.send(
      'enrollment-completed',
      {
        tenantId: context.tenantId, studentId, schoolId, academicYearId, gradeLevel, enrollmentId,
        enrollmentType: enrollment.enrollmentType ?? 'new', entrySource: enrollment.entrySource ?? 'admission', enrollmentDate: enrollment.entryDate,
        studentName: `${student.firstName} ${student.lastName}`.trim(), termStartDate: year.startDate, termEndDate: year.endDate,
      },
      context,
      { tenantId: context.tenantId, studentId, schoolId, enrollmentId },
    );
  }

  private auditService(): AcademicAuditService {
    if (!this.audit) throw new Error('EnrollmentService: AcademicAuditService is not provided');
    return this.audit;
  }

  /** ACAD-5.B04 — `POST …/students/:studentId/re-enroll`: `planReEnroll` committed with its audit row. */
  async reEnrollStudent(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    dto: ReEnrollStudentDto,
    context: RequestContext,
    ids: { emisStudentId?: string } = {},
  ): Promise<EnrollmentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const plan = await this.planReEnroll(client, schoolId, academicYearId, studentId, dto, context, new Date().toISOString(), ids);
    let outcome: 'committed' | 'already-recorded';
    try {
      outcome = await this.auditService().commit(client, context, plan.items, [plan.event]);
    } catch (error) {
      throw reEnrollConflict(error, 0, studentId) ?? error;
    }
    this.logger.log(`Student re-enrolled: ${studentId} at ${schoolId} for ${academicYearId} (${outcome})`);
    if (outcome === 'committed') await plan.finish();
    return this.toEnrollmentResponse(plan.enrollment);
  }

  /**
   * The checks every new StudentSchoolAssociation passes, and its row: the
   * academic year exists and is active, the entry date falls inside it, and
   * no other school is still the student's main school on that date.
   */
  async buildEnrollment(
    dto: CreateEnrollmentDto,
    student: Student,
    client: DynamoDBDocumentClient,
    context: RequestContext,
    now: string,
    enrollmentId: string = uuid(),
    opts: { leavingSchoolId?: string } = {},
  ): Promise<{ enrollment: Enrollment; year: AcademicYearResponse; entryDate: string; enrollmentId: string }> {
    if (dto.lastGradePassed && dto.enrollmentType !== 'transfer') {
      throw new BadRequestException({
        code: 'LAST_GRADE_PASSED_TRANSFER_ONLY',
        message: 'lastGradePassed is recorded on a transfer-in enrollment (enrollmentType transfer)',
        meta: { field: 'lastGradePassed', enrollmentType: dto.enrollmentType },
      });
    }
    // A student who is not active yet becomes one more active student; an active one (a transfer) is already counted.
    if (student.status !== 'active') await this.assertStudentRoom(context);
    // Validate academic year exists and is active
    const identityCtx = {
      tenantId: context.tenantId,
      jwtToken: context.jwtToken,
    };
    const years = await this.identityClient.getAcademicYears(dto.schoolId, identityCtx as any);
    const year = years.find(y => y.yearId === dto.academicYearId);
    if (!year) {
      throw new BadRequestException(`Academic year ${dto.academicYearId} not found`);
    }
    if (year.status !== 'active') {
      throw new BadRequestException(`Academic year must be in 'active' status for enrollment`);
    }

    // Ed-Fi: Use entryDate (canonical) with fallback to enrollmentDate (legacy)
    const entryDate = dto.enrollmentDate || (await schoolDay(this.identityClient, context));

    // Validate entry date falls within academic year range
    if (entryDate < year.startDate || entryDate > year.endDate) {
      throw new BadRequestException(
        `Entry date ${entryDate} is outside the academic year range (${year.startDate} to ${year.endDate})`
      );
    }

    if (dto.primarySchool !== false) {
      await this.refuseSecondMainSchool(client, context, dto.studentId, dto.schoolId, entryDate, year.endDate, opts.leavingSchoolId);
    }

    const enrollment = createEnrollmentEntity(
      context.tenantId,
      enrollmentId,
      dto.studentId,
      dto.schoolId,
      dto.academicYearId,
      {
        gradeLevel: dto.gradeLevel,
        studentName: `${student.firstName} ${student.lastName}`,
        status: 'enrolled',
        // Ed-Fi canonical fields
        entryDate,
        exitWithdrawDate: undefined,
        // Legacy fields (kept for backward compat)
        enrollmentDate: entryDate,
        startDate: entryDate,
        sectionId: dto.sectionId,
        enrollmentType: dto.enrollmentType || 'new',
        entrySource: dto.enrollmentType === 'transfer' ? 'transfer' : 'admission',
        previousSchoolName: dto.previousSchoolName,
        lastGradePassed: dto.lastGradePassed,
        ...(student.isTestRecord && { isTestRecord: true }),
        transferReason: dto.transferReason,
        notes: dto.notes,
        // Ed-Fi StudentSchoolAssociation fields
        entryGradeLevelDescriptor: dto.entryGradeLevelDescriptor,
        entryTypeDescriptor: dto.entryTypeDescriptor,
        enrollmentTypeDescriptor: dto.enrollmentTypeDescriptor,
        residencyStatusDescriptor: dto.residencyStatusDescriptor,
        primarySchool: dto.primarySchool ?? true,
        fullTimeEquivalency: dto.fullTimeEquivalency ?? 1.0,
        repeatGradeIndicator: dto.repeatGradeIndicator ?? false,
        calendarCode: dto.calendarCode,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    return { enrollment, year, entryDate, enrollmentId };
  }

  /**
   * Bulk-import fast path for enrollment creation.
   *
   * Skips two N×O(1) costs that the full createEnrollment incurs and that
   * are unsafe at 779-row scale:
   *   1. `getAcademicYears` HTTP call to identity (worker pre-validates ONCE
   *      at the start of the import; year is passed in here).
   *   2. `dataScopeService.resolveScope` — the import endpoint is gated on
   *      `students:create` permission already; data-scope is row-level
   *      defense-in-depth aimed at non-admin actors which don't reach
   *      this code path.
   *
   * Caller must:
   *   - Pre-fetch & pre-validate `year` (status === 'active' + bounds).
   *   - Pass the `student` row (worker has it from the createStudent return).
   *   - Pass a `sharedClient` to skip per-call STS overhead (worker
   *     acquires one client up front and reuses for all enrollments).
   *
   * On entry-date out-of-range: throws BadRequestException — caller catches
   * and emits a finding without aborting the rest of the batch.
   */
  async createEnrollmentForImport(args: {
    studentId: string;
    studentName: string;
    schoolId: string;
    gradeLevel: string;
    year: AcademicYearResponse;
    sharedClient: DynamoDBDocumentClient;
    context: RequestContext;
  }): Promise<EnrollmentResponseDto> {
    const { studentId, studentName, schoolId, year, gradeLevel, sharedClient, context } = args;
    const now = new Date().toISOString();
    const today = await schoolDay(this.identityClient, context);

    // Entry date defaults to today, clamped into the academic year window.
    // For an import that happens mid-year, today is the right entry date.
    // For a future-dated AY (status='active' AND startDate>today is rare but
    // possible), use the AY start so we don't generate out-of-range errors.
    const entryDate = today < year.startDate ? year.startDate : today;
    if (entryDate > year.endDate) {
      throw new BadRequestException(
        `Cannot enroll into academic year that has already ended ` +
          `(year=${year.yearId} endDate=${year.endDate})`,
      );
    }

    // Defensive: same-SK existence check. Cheap (one GetItem), and protects
    // against a re-import edge case where dedup already passed but a stale
    // enrollment row from a prior run is still present.
    const existing = await this.dynamoDBClient.getItem<Enrollment>(
      sharedClient,
      context.tenantId,
      EntityKeyBuilder.enrollment(schoolId, year.yearId, studentId),
    );
    if (existing) {
      throw new ConflictException(
        `Enrollment already exists for student ${studentId} in year ${year.yearId}`,
      );
    }

    await this.refuseSecondMainSchool(sharedClient, context, studentId, schoolId, entryDate, year.endDate);

    const enrollmentId = uuid();
    const enrollment = createEnrollmentEntity(
      context.tenantId,
      enrollmentId,
      studentId,
      schoolId,
      year.yearId,
      {
        gradeLevel,
        studentName,
        status: 'enrolled',
        entryDate,
        exitWithdrawDate: undefined,
        enrollmentDate: entryDate,
        startDate: entryDate,
        enrollmentType: 'new',
        entrySource: 'import',
        primarySchool: true,
        fullTimeEquivalency: 1.0,
        repeatGradeIndicator: false,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      },
    );

    try {
      await this.auditService().put(sharedClient, context, enrollment, 'attribute_not_exists(entityKey)', enrolledEvent(enrollment));
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException(`Enrollment already exists for student ${studentId} in year ${year.yearId}`);
      }
      throw err;
    }

    // Transition student to active + set enrollment date. Use sharedClient.
    await this.dynamoDBClient.updateItem(
      sharedClient,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
      'SET currentGradeLevel = :gradeLevel, enrollmentDate = :enrollmentDate, ' +
        'primarySchoolId = :schoolId, gsi1pk = :gsi1pk, #status = :active, ' +
        'updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
      {
        ':zero': 0,
        ':inc': 1,
        ':gradeLevel': gradeLevel,
        ':enrollmentDate': entryDate,
        ':schoolId': schoolId,
        ':gsi1pk': GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        ':active': 'active',
        ':updatedAt': now,
        ':updatedBy': context.userId,
      },
      undefined,
      { '#status': 'status', '#version': 'version' },
    );

    // Fire-and-forget event publishing — same as createEnrollment. No awaits;
    // failures here don't fail the row.
    this.eventsService.publishEnrollmentCompleted(
      context.tenantId,
      enrollmentId,
      studentId,
      schoolId,
      year.yearId,
      gradeLevel,
    ).catch((err) => this.logger.error(
      `Failed to publish EnrollmentCompleted event (import): ${err.message}`,
    ));

    await this.financeWebhooks.send(
      'enrollment-completed',
      {
        tenantId: context.tenantId,
        studentId,
        schoolId,
        academicYearId: year.yearId,
        gradeLevel,
        enrollmentId,
        enrollmentType: 'new',
        entrySource: 'import',
        enrollmentDate: entryDate,
        studentName,
        termStartDate: year.startDate,
        termEndDate: year.endDate,
      },
      context,
      { source: 'import', tenantId: context.tenantId, studentId, schoolId, enrollmentId },
    );

    return this.toEnrollmentResponse(enrollment);
  }

  /**
   * Get enrollment by student and year
   */
  async getEnrollment(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    context: RequestContext
  ): Promise<EnrollmentResponseDto> {
    this.logger.debug(`getEnrollment: entry, schoolId=${schoolId}, yearId=${academicYearId}, studentId=${studentId}`);
    // Row-level security: verify student is in user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
      throw new NotFoundException('Enrollment not found');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const enrollment = await this.dynamoDBClient.getItem<Enrollment>(
      client,
      context.tenantId,
      EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId)
    );

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }

    return this.toEnrollmentResponse(enrollment, scope);
  }

  /**
   * List enrollments for a school/year
   */
  async listEnrollments(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
    limit: number = 50,
    lastEvaluatedKey?: string,
    filters?: {
      gradeLevel?: string;
      status?: string;
      /** Student name or number, case- and diacritic-insensitive substring. */
      search?: string;
    }
  ): Promise<PaginatedResult<EnrollmentResponseDto>> {
    this.logger.debug(`listEnrollments: entry, schoolId=${schoolId}, yearId=${academicYearId}, limit=${limit}, filters=${JSON.stringify({ gradeLevel: filters?.gradeLevel, status: filters?.status })}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const exclusiveStartKey = decodeKey(lastEvaluatedKey, { expected: { tenantId: context.tenantId, gsi1pk }, keys: gsiKeyNames('GSI1') });
    const pageLimit = clampLimit(limit);

    let filterExpression = 'entityType = :entityType';
    const expressionValues: Record<string, any> = {
      ':entityType': 'ENROLLMENT',
    };
    const expressionNames: Record<string, string> = {};

    if (filters?.status) {
      filterExpression += ' AND #status = :status';
      expressionValues[':status'] = filters.status;
      expressionNames['#status'] = 'status';
    }

    if (filters?.gradeLevel) {
      filterExpression += ' AND gradeLevel = :gradeLevel';
      expressionValues[':gradeLevel'] = filters.gradeLevel;
    }

    // Resolve data scope for row-level security (Teacher → section-scoped)
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);

    const filterNames = Object.keys(expressionNames).length > 0 ? expressionNames : undefined;
    const readPage = (startKey: Record<string, unknown> | undefined, pageSize: number) =>
      this.dynamoDBClient.queryGSI<Enrollment>(
        client,
        'GSI1',
        gsi1pk,
        `ENROLLMENT#${academicYearId}`,
        'begins_with',
        filterExpression,
        expressionValues,
        filterNames,
        pageSize,
        true,
        startKey,
      );

    const term = searchTerm(filters?.search);
    const inScope = scope.type === 'school' ? undefined : new Set(scope.studentIds ?? []);
    if (inScope && inScope.size === 0) {
      return { items: [], lastEvaluatedKey: undefined, hasMore: false };
    }

    let pagedItems: Enrollment[];
    let nextKey: string | undefined;
    let hasMore: boolean;
    let partial = false;
    // DynamoDB applies the grade and status filters after Limit too, so one
    // read can return an empty page that still has more.
    const filtered = !!(filters?.gradeLevel || filters?.status);
    if (!inScope && !term && !filtered) {
      const result = await readPage(exclusiveStartKey, pageLimit);
      pagedItems = result.items;
      nextKey = result.lastEvaluatedKey;
      hasMore = result.hasMore;
    } else {
      // Limit applies before the scope check and the in-memory search; read
      // on until `limit` rows match and resume after the last one returned.
      // A search matches the student record (all name parts, student number)
      // and falls back to the enrollment's own name snapshot.
      const students = new Map<string, Student>();
      const page = await queryMatches<Enrollment>({
        read: async (startKey, pageSize) => {
          const result = await readPage(startKey, pageSize);
          if (term) await this.loadStudents(client, context.tenantId, result.items, students);
          return { items: result.items, lastEvaluatedKey: decodeKey(result.lastEvaluatedKey) };
        },
        keyOf: (e) => gsiItemKey('GSI1', e),
        match: (e) => {
          if (inScope && !(e.studentId && inScope.has(e.studentId))) return false;
          if (!term) return true;
          const student = students.get(e.studentId);
          return student ? studentMatchesSearch(student, term) : matchesSearch(term, e.studentName);
        },
        limit: pageLimit,
        startKey: exclusiveStartKey,
      });
      pagedItems = page.items;
      nextKey = encodeKey(page.lastEvaluatedKey);
      hasMore = page.hasMore;
      partial = page.partial;
      for (const e of pagedItems) {
        const student = students.get(e.studentId);
        if (!e.studentName && student) e.studentName = `${student.firstName} ${student.lastName}`;
      }
    }

    // Hydrate student names for enrollments missing denormalized studentName
    const needsName = pagedItems.filter(e => !e.studentName);
    if (needsName.length > 0) {
      const studentKeys = [...new Set(needsName.map(e => e.studentId))].map(sid => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.student(sid),
      }));
      try {
        const students = await this.dynamoDBClient.batchGetItems<Student>(client, studentKeys);
        const nameMap = new Map(students.map(s => [s.studentId, `${s.firstName} ${s.lastName}`]));
        for (const enrollment of needsName) {
          enrollment.studentName = nameMap.get(enrollment.studentId);
        }
      } catch (err) {
        this.logger.warn(`Failed to resolve student names for enrollment list: ${err}`);
      }
    }

    this.logger.debug(`listEnrollments: returning ${pagedItems.length} enrollments, scope=${scope.type}, hasMore=${hasMore}`);
    return {
      items: pagedItems.map(e => this.toEnrollmentResponse(e, scope)),
      lastEvaluatedKey: nextKey,
      hasMore,
      ...(partial ? { partial } : {}),
    };
  }

  /** Student rows for `enrollments` not yet in `into`, read by key. */
  private async loadStudents(
    client: DynamoDBDocumentClient,
    tenantId: string,
    enrollments: Enrollment[],
    into: Map<string, Student>,
  ): Promise<void> {
    const ids = [...new Set(enrollments.map(e => e.studentId).filter(id => id && !into.has(id)))];
    if (ids.length === 0) return;
    const rows = await this.dynamoDBClient.batchGetItems<Student>(
      client,
      ids.map(id => ({ tenantId, entityKey: EntityKeyBuilder.student(id) })),
    );
    for (const row of rows) into.set(row.studentId, row);
  }

  /**
   * Get enrollment history for a student
   */
  private async retireCertificate(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      await retireLeavingCertificate(
        { dynamoDb: this.dynamoDBClient, audit: this.auditService(), verify: new DocVerifyIndexService() },
        client, context, schoolId, studentId,
      );
    } catch (error) {
      this.logger.error(`Leaving certificate not revoked on re-admission: schoolId=${schoolId} (${(error as { name?: string }).name ?? 'error'})`);
    }
  }

  async getStudentEnrollmentHistory(
    studentId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<EnrollmentResponseDto[]> {
    this.logger.debug(`getStudentEnrollmentHistory: entry, studentId=${studentId}, schoolId=${schoolId || 'all'}`);
    // Row-level security: if schoolId is available, check scope
    let scope: DataScope | undefined;
    if (schoolId) {
      scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
      if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
        return []; // Out of scope — return empty instead of 403 for graceful degradation
      }
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const result = await this.dynamoDBClient.queryGSI<Enrollment>(
      client,
      'GSI2',
      studentId,
      'ENROLLMENT#',
      'begins_with',
      'tenantId = :tenantId',
      { ':tenantId': context.tenantId },
      undefined,
      100,
      false  // Sort descending
    );

    // #767: a school-scoped caller sees only the named school's enrollments;
    // a TenantAdmin keeps the student's whole history.
    const items = schoolId && context.role !== 'TenantAdmin'
      ? result.items.filter(e => e.schoolId === schoolId)
      : result.items;
    this.logger.debug(`getStudentEnrollmentHistory: returning ${items.length} of ${result.items.length} enrollment records`);
    return items.map(e => this.toEnrollmentResponse(e, scope));
  }

  /**
   * Update enrollment
   */
  async updateEnrollment(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    updateEnrollmentDto: UpdateEnrollmentDto,
    context: RequestContext
  ): Promise<EnrollmentResponseDto> {
    this.logger.debug(`updateEnrollment: entry, schoolId=${schoolId}, yearId=${academicYearId}, studentId=${studentId}`);
    // Write authorization: verify student is in user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isStudentInScope(scope, studentId)) {
      throw new ForbiddenException('You do not have access to update this enrollment');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const enrollment = await this.dynamoDBClient.getItem<Enrollment>(
      client,
      context.tenantId,
      EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId),
      true,
    );

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    // Update fields
    const fields = [
      'gradeLevel', 'endDate', 'withdrawalDate', 'sectionId',
      'specialEducation', 'eslStatus',
      'lunchStatus', 'transportation', 'documentsReceived', 'notes'
    ];

    for (const field of fields) {
      const value = (updateEnrollmentDto as any)[field];
      if (value !== undefined) {
        updates.push(`${field} = :${field}`);
        values[`:${field}`] = value;
      }
    }

    // Keep GSI1 sort key in sync with gradeLevel (#1594)
    if (updateEnrollmentDto.gradeLevel !== undefined) {
      updates.push('gsi1sk = :gsi1sk');
      values[':gsi1sk'] = `ENROLLMENT#${academicYearId}#${updateEnrollmentDto.gradeLevel}`;
    }

    // Note: Status changes should go through dedicated methods (withdrawStudent, updateEnrollmentStatus)
    // UpdateEnrollmentDto is for non-status field updates only

    if (updates.length === 0) {
      return this.toEnrollmentResponse(enrollment);
    }

    // ACAD-QA-1 — the same token as the exits: the version read, bumped by this write.
    const guard = versionGuard(enrollment);
    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = if_not_exists(#version, :zero) + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':zero'] = 0;
    values[':inc'] = 1;
    Object.assign(values, guard.values);
    names['#version'] = 'version';

    let updatedEnrollment: Enrollment;
    try {
      updatedEnrollment = await this.dynamoDBClient.updateItem<Enrollment>(
        client,
        context.tenantId,
        EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId),
        `SET ${updates.join(', ')}`,
        values,
        withGuard('attribute_exists(entityKey)', guard),
        names
      );
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'ENROLLMENT_CHANGED', message: 'The enrollment changed meanwhile; reload and try again' });
      }
      throw err;
    }

    this.logger.log(`Enrollment updated: ${enrollment.enrollmentId}`);

    return this.toEnrollmentResponse(updatedEnrollment);
  }

  /**
   * Withdraw student from enrollment
   */
  async withdrawStudent(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    withdrawDto: WithdrawStudentDto,
    context: RequestContext
  ): Promise<EnrollmentResponseDto> {
    this.logger.debug(`withdrawStudent: entry, schoolId=${schoolId}, yearId=${academicYearId}, studentId=${studentId}`);
    // Write authorization: verify student is in user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isStudentInScope(scope, studentId)) {
      throw new ForbiddenException('You do not have access to withdraw this student');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    const enrollment = await this.dynamoDBClient.getItem<Enrollment>(
      client,
      context.tenantId,
      EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId),
      true,
    );

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }

    const finished = await this.finishedExit(client, context, enrollment, 'withdrawn', withdrawDto.withdrawalDate, `Student withdrawn: ${withdrawDto.reason}`);
    if (finished) return finished;

    // Validate status transition via state machine
    try {
      validateTransition(enrollment.status, 'withdrawn');
    } catch (err: any) {
      throw new BadRequestException(err.message);
    }

    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) throw new NotFoundException('Student not found');
    const guard = await versionGuardIfOn('academics', student);

    // Combine reason and notes for the entity notes field
    const withdrawalNotes = withdrawDto.notes 
      ? `${withdrawDto.reason}. ${withdrawDto.notes}`
      : withdrawDto.reason;

    // Validate exitWithdrawDate >= entryDate
    const entryDate = enrollment.entryDate || enrollment.enrollmentDate;
    if (withdrawDto.withdrawalDate < entryDate) {
      throw new BadRequestException(
        `Withdrawal date ${withdrawDto.withdrawalDate} cannot be before entry date ${entryDate}`
      );
    }

    const exitType = await checkedExitType('enrollment.withdraw', withdrawDto.exitWithdrawTypeDescriptor, withdrawDto.exitWithdrawTypeDescriptor, context.tenantId);
    const table = this.dynamoDBClient.getTableName();
    const dues = await transferCertificateDues(this.duesReader, schoolId, studentId, withdrawDto.transferCertificate, scope.role, context);
    const tc = await transferCertificateWrite(table, context.tenantId, schoolId, studentId, withdrawDto.transferCertificate, now, dues);
    // ACAD-5.B11 (ADR-07) — the association's exit, the student's status and
    // the audit row commit together; a concurrent change of the association
    // refuses instead of overwriting it.
    try {
      await this.auditService().commit(client, context, [
        exitAssociation(table, context.tenantId, EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId), enrollment, {
          status: 'withdrawn', exitDate: withdrawDto.withdrawalDate, exitType, withdrawalDate: withdrawDto.withdrawalDate, notes: withdrawalNotes, tc, now, by: context.userId,
        }),
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
            UpdateExpression: 'SET #status = :status, withdrawalDate = :withdrawalDate, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
            ConditionExpression: withGuard('attribute_exists(entityKey)', guard),
            ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
            ExpressionAttributeValues: {
              ':status': 'withdrawn', ':withdrawalDate': withdrawDto.withdrawalDate, ':updatedAt': now, ':updatedBy': context.userId, ':zero': 0, ':inc': 1, ...guard?.values,
            },
          },
        },
        ...(tc ? [tc.claim] : []),
      ], [exitAuditEvent(schoolId, academicYearId, studentId, 'STUDENT_WITHDRAWN', enrollment, {
        status: 'withdrawn', exitWithdrawDate: withdrawDto.withdrawalDate, exitWithdrawTypeDescriptor: exitType, ...tc?.after,
      }, withdrawDto.reason)]);
    } catch (err: unknown) {
      throw (tc && transferCertificateConflict(err, 2, withdrawDto.transferCertificate?.transferCertificateNumber)) ?? exitConflict(err) ?? versionConflictOr(err, guard, 1);
    }
    const updatedEnrollment: Enrollment = {
      ...enrollment, status: 'withdrawn', exitWithdrawDate: withdrawDto.withdrawalDate, withdrawalDate: withdrawDto.withdrawalDate,
      endDate: withdrawDto.withdrawalDate, exitWithdrawTypeDescriptor: exitType, notes: withdrawalNotes, updatedAt: now, updatedBy: context.userId,
      ...tc?.after,
    };
    await this.scheduleAccessExpiry(client, context.tenantId, studentId, schoolId, 'withdrawn', withdrawDto.withdrawalDate);

    const classrooms = await this.endSectionAssociations(
      client, context, schoolId, studentId, academicYearId, withdrawDto.withdrawalDate, `Student withdrawn: ${withdrawDto.reason}`,
    );

    this.logger.log(`Student withdrawn: ${studentId} from ${schoolId}`);

    // Fire-and-forget event
    this.eventsService.publishStudentWithdrawn(
      context.tenantId,
      enrollment.enrollmentId,
      studentId,
      schoolId,
      withdrawDto.withdrawalDate,
      withdrawDto.reason,
    ).catch(err => this.logger.error(`Failed to publish StudentWithdrawn event: ${err.message}`, err.stack));

    // Notify finance to cancel draft invoices (queued or inline, as above).
    await this.financeWebhooks.send(
      'student-withdrawn',
      { tenantId: context.tenantId, studentId, schoolId },
      context,
      { tenantId: context.tenantId, studentId, schoolId },
    );

    // Audit trail
    this.appendAuditEntry(
      client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId),
      'WITHDRAWN',
      { reason: withdrawDto.reason, exitWithdrawDate: withdrawDto.withdrawalDate, exitWithdrawTypeDescriptor: withdrawDto.exitWithdrawTypeDescriptor },
      context,
    ).catch(() => {});

    this.assertClassroomsEnded(classrooms);
    return this.toEnrollmentResponse(updatedEnrollment);
  }

  /**
   * Transfer student to another school
   */
  async transferStudent(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    transferDto: TransferStudentDto,
    context: RequestContext
  ): Promise<EnrollmentResponseDto> {
    this.logger.debug(`transferStudent: entry, fromSchoolId=${schoolId}, yearId=${academicYearId}, studentId=${studentId}, toSchoolId=${transferDto.newSchoolId}`);
    // Write authorization: verify student is in user's data scope at source school
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isStudentInScope(scope, studentId)) {
      throw new ForbiddenException('You do not have access to transfer this student');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    // Map DTO fields to internal format
    const transferData = transferDtoToTransferData(transferDto);

    // Get current enrollment
    const currentEnrollment = await this.dynamoDBClient.getItem<Enrollment>(
      client,
      context.tenantId,
      EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId),
      true,
    );

    if (!currentEnrollment) {
      throw new NotFoundException('Current enrollment not found');
    }

    const finished = await this.finishedExit(client, context, currentEnrollment, 'transferred', transferData.effectiveDate, 'Student transferred to another school');
    if (finished) return finished;

    // Validate status transition via state machine
    try {
      validateTransition(currentEnrollment.status, 'transferred');
    } catch (err: any) {
      throw new BadRequestException(err.message);
    }

    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) throw new NotFoundException('Student not found');
    const guard = await versionGuardIfOn('academics', student);

    // #1530 — the destination association records the target school's own
    // session for the transfer date, through the same checks as create.
    const targetYears = await this.identityClient.getAcademicYears(transferData.toSchoolId, { tenantId: context.tenantId, jwtToken: context.jwtToken } as any);
    const matches = targetYears.filter((y) => transferData.effectiveDate >= y.startDate && transferData.effectiveDate <= y.endDate);
    const targetYear = matches.find((y) => y.status === 'active') ?? matches[0];
    if (!targetYear) {
      throw new BadRequestException({
        code: 'TRANSFER_DATE_OUTSIDE_TARGET_YEARS',
        message: `The transfer date ${transferData.effectiveDate} falls in none of the destination school's academic years`,
        meta: { toSchoolId: transferData.toSchoolId, effectiveDate: transferData.effectiveDate },
      });
    }
    if (targetYear.status !== 'active') {
      throw new BadRequestException({
        code: 'TRANSFER_TARGET_YEAR_NOT_ACTIVE',
        message: `The destination school's academic year for ${transferData.effectiveDate} is not active`,
        meta: { toSchoolId: transferData.toSchoolId, academicYearId: targetYear.yearId, status: targetYear.status },
      });
    }
    const targetYearId = targetYear.yearId;
    const built = await this.buildEnrollment({
      studentId,
      schoolId: transferData.toSchoolId,
      academicYearId: targetYearId,
      gradeLevel: transferData.newGradeLevel || currentEnrollment.gradeLevel,
      enrollmentDate: transferData.effectiveDate,
      enrollmentType: 'transfer',
      transferReason: transferData.reason,
      notes: transferData.notes,
    } as CreateEnrollmentDto, student, client, context, now, uuid(), { leavingSchoolId: schoolId });
    const newEnrollment: Enrollment = {
      ...built.enrollment,
      studentName: currentEnrollment.studentName,
      previousSchoolId: schoolId,
      specialEducation: currentEnrollment.specialEducation,
      eslStatus: currentEnrollment.eslStatus,
      lunchStatus: currentEnrollment.lunchStatus,
      transportation: currentEnrollment.transportation,
      ...(currentEnrollment.isTestRecord && { isTestRecord: true }),
    };

    // CORE-11.B02 (LC-13) — close the source enrollment, open the destination
    // one and move the student's school together, or not at all. The source
    // must still be in the status read above and the destination must not
    // exist yet, so a racing transfer or enrollment fails instead of
    // overwriting the other.
    const table = this.dynamoDBClient.getTableName();
    // CORE-11.B01 (POL-05) — with `guardianAccessLifecycle` on, the guardians'
    // and the student's portal access moves school in the same write.
    const accessMoves = (await flag('academics', 'guardianAccessLifecycle')) === 'on'
      ? await this.transferAccessMoves(client, context.tenantId, student, schoolId, transferData.toSchoolId)
      : [];
    const exitType = await checkedExitType('enrollment.transfer', transferDto.exitWithdrawTypeDescriptor, 'Transferred', context.tenantId);
    const dues = await transferCertificateDues(this.duesReader, schoolId, studentId, transferDto.transferCertificate, scope.role, context);
    const tc = await transferCertificateWrite(table, context.tenantId, schoolId, studentId, transferDto.transferCertificate, now, dues);
    const tcIndex = 3 + accessMoves.length;
    try {
      await this.auditService().commit(client, context, [
        exitAssociation(table, context.tenantId, EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId), currentEnrollment, {
          status: 'transferred', exitDate: transferData.effectiveDate, exitType, withdrawalDate: transferData.effectiveDate,
          notes: `Transferred to school ${transferData.toSchoolId}. Reason: ${transferData.reason || 'N/A'}`, tc, now, by: context.userId,
        }),
        { Put: { TableName: table, Item: newEnrollment, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        {
          // Update student's primary school; the school roster (GSI1) moves with it.
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
            UpdateExpression: 'SET primarySchoolId = :schoolId, gsi1pk = :gsi1pk, #status = :status, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
            ConditionExpression: withGuard('attribute_exists(entityKey)', guard),
            ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
            ExpressionAttributeValues: {
              ':schoolId': transferData.toSchoolId,
              ':gsi1pk': GSIKeyBuilder.schoolScope(context.tenantId, transferData.toSchoolId),
              ':status': 'active',
              ':updatedAt': now,
              ':updatedBy': context.userId,
              ':zero': 0,
              ':inc': 1,
              ...guard?.values,
            },
          },
        },
        ...accessMoves,
        ...(tc ? [tc.claim] : []),
      ], [exitAuditEvent(schoolId, academicYearId, studentId, 'STUDENT_TRANSFERRED_OUT', currentEnrollment, {
        status: 'transferred', exitWithdrawDate: transferData.effectiveDate, exitWithdrawTypeDescriptor: exitType, toSchoolId: transferData.toSchoolId, ...tc?.after,
      }, transferData.reason)]);
    } catch (err: unknown) {
      const taken = tc && transferCertificateConflict(err, tcIndex, transferDto.transferCertificate?.transferCertificateNumber);
      if (taken) throw taken;
      const cancelled = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (cancelled?.name === 'TransactionCanceledException') {
        const failed = (i: number) => cancelled.CancellationReasons?.[i]?.Code === 'ConditionalCheckFailed';
        if (failed(1)) {
          throw new ConflictException({ code: 'TRANSFER_DESTINATION_EXISTS', message: 'The student already has an enrollment at the destination school for this academic year' });
        }
        // Two transactions in flight on one row: DynamoDB cancels one of them.
        if (failed(0) || cancelled.CancellationReasons?.[0]?.Code === 'TransactionConflict') {
          throw new ConflictException({ code: 'ENROLLMENT_CHANGED', message: 'The enrollment changed while the transfer was being made; reload and try again' });
        }
        if (cancelled.CancellationReasons?.some((r) => r.Code === 'TransactionConflict')) {
          throw new ConflictException({ code: 'STUDENT_CHANGED', message: 'The student\'s records changed while the transfer was being made; reload and try again' });
        }
        if (failed(2)) {
          if (guard) versionConflictOr(err, guard, 2);
          throw new NotFoundException('Student not found');
        }
      }
      throw err;
    }

    const classrooms = await this.endSectionAssociations(
      client, context, schoolId, studentId, academicYearId, transferData.effectiveDate, 'Student transferred to another school',
    );

    this.logger.log(`Student transferred: ${studentId} from ${schoolId} to ${transferData.toSchoolId}`);

    // Fire-and-forget event
    this.eventsService.publishStudentTransferred(
      context.tenantId,
      studentId,
      schoolId,
      transferData.toSchoolId,
      transferData.effectiveDate,
    ).catch(err => this.logger.error(`Failed to publish StudentTransferred event: ${err.message}`, err.stack));

    // Audit trail: source enrollment closed
    this.appendAuditEntry(
      client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId),
      'TRANSFERRED_OUT',
      { toSchoolId: transferData.toSchoolId, effectiveDate: transferData.effectiveDate, reason: transferData.reason },
      context,
    ).catch(() => {});

    // Audit trail: new enrollment at destination
    this.appendAuditEntry(
      client, context.tenantId, EntityKeyBuilder.enrollment(transferData.toSchoolId, targetYearId, studentId),
      'TRANSFERRED_IN',
      { fromSchoolId: schoolId, effectiveDate: transferData.effectiveDate },
      context,
    ).catch(() => {});

    this.assertClassroomsEnded(classrooms);
    return this.toEnrollmentResponse(newEnrollment);
  }

  /**
   * ACAD-5.B12 (#1262.3, ADR-11) — the school's entries and exits between two
   * school-local dates, inclusive: every StudentSchoolAssociation of the
   * school (all years, all pages) whose entry date or exit date falls in the
   * range, within the caller's student scope. Exits are withdrawals and
   * transfers out (no-shows are withdrawals); a graduation is not a movement.
   * Ordered by date, then name, then kind; paged by offset with a cursor
   * bound to the range.
   */
  async listMovements(schoolId: string, query: MovementsQueryDto, context: RequestContext): Promise<MovementsResponseDto> {
    const { from, to } = query;
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (!(days >= 0) || days >= MOVEMENTS_MAX_DAYS) {
      throw new BadRequestException({
        code: 'MOVEMENTS_RANGE_INVALID',
        message: `from must not be after to, and the range is at most ${MOVEMENTS_MAX_DAYS} days`,
        meta: { from, to, maxDays: MOVEMENTS_MAX_DAYS },
      });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student') {
      throw new ForbiddenException({ code: 'MOVEMENTS_STAFF_ONLY', message: 'Movements are read by school staff' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const all = await queryEveryPage<Enrollment>(async (startKey, pageSize) => {
      const page = await this.dynamoDBClient.queryGSI<Enrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'ENROLLMENT#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'ENROLLMENT' }, undefined, pageSize, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    }, 1000);
    const inRange = (d: string | undefined): d is string => !!d && d >= from && d <= to;
    const movements: MovementDto[] = [];
    for (const e of this.dataScopeService.filterByStudentScope(scope, all)) {
      const base = { studentId: e.studentId, studentName: e.studentName, gradeLevel: e.gradeLevel, academicYearId: e.academicYearId, enrollmentId: e.enrollmentId };
      const entry = e.entryDate ?? e.enrollmentDate;
      if (inRange(entry)) {
        movements.push({ kind: 'entry', date: entry, ...base, enrollmentType: e.enrollmentType as MovementDto['enrollmentType'], ...(e.previousSchoolName && { previousSchoolName: e.previousSchoolName }) });
      }
      const exit = e.exitWithdrawDate ?? e.withdrawalDate;
      if ((e.status === 'withdrawn' || e.status === 'transferred') && inRange(exit)) {
        const code = exitTypeEntry(e.exitWithdrawTypeDescriptor)?.code;
        movements.push({
          kind: 'exit', date: exit, ...base, exitStatus: e.status,
          ...(e.exitWithdrawTypeDescriptor && { exitWithdrawTypeDescriptor: e.exitWithdrawTypeDescriptor }),
          ...(code && { exitCode: code }),
          ...((e.transferReason || e.notes) && { note: e.transferReason || e.notes }),
        });
      }
    }
    movements.sort((a, b) => a.date.localeCompare(b.date) || (a.studentName ?? '').localeCompare(b.studentName ?? '') || a.kind.localeCompare(b.kind) || a.enrollmentId.localeCompare(b.enrollmentId));

    const q = createHash('sha256').update(`${schoolId}|${from}|${to}`).digest('hex').slice(0, 16);
    const offset = query.cursor ? Number(decodeKey(query.cursor, { expected: { q }, keys: ['o', 'q'] })!.o) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new BadRequestException('Invalid cursor');
    const items = movements.slice(offset, offset + query.limit);
    const next = offset + items.length;
    const hasMore = next < movements.length;
    return {
      schoolId, from, to, items, hasMore, total: movements.length,
      counts: { entries: movements.filter((m) => m.kind === 'entry').length, exits: movements.filter((m) => m.kind === 'exit').length },
      ...(hasMore && { lastEvaluatedKey: encodeKey({ o: next, q }) }),
    };
  }

  /**
   * Get enrollment summary for a school
   */
  async getEnrollmentSummary(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
    recentSince?: string,
  ): Promise<EnrollmentSummaryDto> {
    this.logger.debug(`getEnrollmentSummary: entry, schoolId=${schoolId}, yearId=${academicYearId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // CORE-12.B01 — the same definition the dashboard overview uses.
    const counts = summariseEnrollments(await readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId), new Date(), recentSince,
      await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
    this.logger.debug(`getEnrollmentSummary: totalEnrolled=${counts.totalEnrolled}, recentEnrollments=${counts.recentEnrollments}, recentWithdrawals=${counts.recentWithdrawals}`);
    return { schoolId, academicYearId, ...counts, ...(recentSince && { recentSince }) };
  }

  /**
   * A student has one main school at a time. Each school has its own academic
   * years, so another school's association is judged by its dates: it runs to
   * its exit date, else to the end of its year. A year that cannot be read
   * counts as still running.
   */
  private async refuseSecondMainSchool(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    studentId: string,
    schoolId: string,
    entryDate: string,
    yearEndDate: string,
    leavingSchoolId?: string,
  ): Promise<void> {
    const result = await this.dynamoDBClient.queryGSI<Enrollment>(
      client,
      'GSI2',
      studentId,
      'ENROLLMENT#',
      'begins_with',
      'tenantId = :tenantId',
      { ':tenantId': context.tenantId },
      undefined,
      100,
    );

    const elsewhere = result.items.filter(
      (e) =>
        e.schoolId !== schoolId &&
        e.schoolId !== leavingSchoolId &&
        MAIN_SCHOOL_LIVE_STATUSES.has(e.status) &&
        e.primarySchool !== false,
    );

    for (const other of elsewhere) {
      if ((other.entryDate ?? other.enrollmentDate) > yearEndDate) continue;
      const until = other.exitWithdrawDate ?? (await this.yearEndDate(other, context));
      if (until === undefined || until >= entryDate) {
        throw new ConflictException({
          code: 'ENROLLED_AT_ANOTHER_SCHOOL',
          message: 'This student is still enrolled at another school. Transfer or withdraw them there first.',
          meta: { studentId },
        });
      }
    }
  }

  private async yearEndDate(enrollment: Enrollment, context: RequestContext): Promise<string | undefined> {
    try {
      return await this.identityRows?.getAcademicYearEndDate(context.tenantId, enrollment.schoolId, enrollment.academicYearId);
    } catch (error) {
      this.logger.warn(`year end unavailable schoolId=${enrollment.schoolId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** The exit is stored but a classroom place is still open: the request is not finished. */
  private assertClassroomsEnded(result: { failed: number }): void {
    if (result.failed === 0) return;
    throw new ServiceUnavailableException({
      code: 'CLASSROOMS_NOT_ENDED',
      message: 'The student has left the school but is still in a classroom. Send the same request again to finish.',
    });
  }

  /**
   * The same exit sent again, after it was stored but left a classroom place
   * open, ends what is left. With nothing left, the caller goes on to the
   * usual refusal.
   */
  private async finishedExit(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    enrollment: Enrollment,
    status: Enrollment['status'],
    exitDate: string | undefined,
    reason: string,
  ): Promise<EnrollmentResponseDto | undefined> {
    if (enrollment.status !== status || !exitDate || enrollment.exitWithdrawDate !== exitDate) return undefined;
    const result = await this.endSectionAssociations(client, context, enrollment.schoolId, enrollment.studentId, enrollment.academicYearId, exitDate, reason);
    this.assertClassroomsEnded(result);
    return result.ended > 0 ? this.toEnrollmentResponse(enrollment) : undefined;
  }

  /** `endStudentSectionAssociations` on this service's table and audit writer. */
  private endSectionAssociations(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    studentId: string,
    academicYearId: string,
    exitDate: string,
    reason: string,
  ): Promise<{ ended: number; failed: number }> {
    return endStudentSectionAssociations(
      { dynamoDBClient: this.dynamoDBClient, audit: () => this.auditService(), logger: this.logger },
      client, context, schoolId, studentId, academicYearId, exitDate, reason,
    );
  }

  // ============================================================
  // Sprint 5: Operational Readiness
  // ============================================================

  /**
   * 5.1 Mark an enrolled student as no-show.
   * Sets withdrawal fields with no-show exit type per Ed-Fi guidelines.
   */
  async markNoShow(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    context: RequestContext,
    body: MarkNoShowDto = {},
  ): Promise<EnrollmentResponseDto> {
    this.logger.debug(`markNoShow: entry, schoolId=${schoolId}, yearId=${academicYearId}, studentId=${studentId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sk = EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId);

    const enrollment = await this.dynamoDBClient.getItem<Enrollment>(
      client, context.tenantId, sk, true,
    );
    if (!enrollment) throw new NotFoundException('Enrollment not found');

    const noShowDate = enrollment.notes?.startsWith('Marked as no-show') ? enrollment.exitWithdrawDate : undefined;
    const finished = await this.finishedExit(client, context, enrollment, 'withdrawn', noShowDate, 'No-show withdrawal');
    if (finished) return finished;

    try {
      validateTransition(enrollment.status, 'withdrawn');
    } catch (err: any) {
      throw new BadRequestException(err.message);
    }

    const now = new Date().toISOString();
    const today = await schoolDay(this.identityClient, context);
    const exitType = await checkedExitType('enrollment.noShow', body.exitWithdrawTypeDescriptor, 'No show', context.tenantId);
    const notes = body.notes?.trim() ? `Marked as no-show — student never attended. ${body.notes.trim()}` : 'Marked as no-show — student never attended';

    try {
      await this.auditService().commit(client, context, [
        exitAssociation(this.dynamoDBClient.getTableName(), context.tenantId, sk, enrollment, {
          status: 'withdrawn', exitDate: today, exitType, withdrawalDate: today, notes, now, by: context.userId,
        }),
      ], [exitAuditEvent(schoolId, academicYearId, studentId, 'STUDENT_NO_SHOW', enrollment, {
        status: 'withdrawn', exitWithdrawDate: today, exitWithdrawTypeDescriptor: exitType,
      }, body.notes?.trim() || undefined)]);
    } catch (err: unknown) {
      throw exitConflict(err) ?? err;
    }
    const updated: Enrollment = {
      ...enrollment, status: 'withdrawn', exitWithdrawDate: today, exitWithdrawTypeDescriptor: exitType, withdrawalDate: today,
      notes, endDate: today, updatedAt: now, updatedBy: context.userId, version: (enrollment.version ?? 0) + 1,
    };

    const classrooms = await this.endSectionAssociations(client, context, schoolId, studentId, academicYearId, today, 'No-show withdrawal');

    this.logger.log(`Enrollment marked no-show: student=${studentId}, school=${schoolId}, year=${academicYearId}`);

    // Audit trail
    this.appendAuditEntry(
      client, context.tenantId, sk, 'NO_SHOW',
      { exitWithdrawDate: today, exitWithdrawTypeDescriptor: exitType },
      context,
    ).catch(() => {});

    this.assertClassroomsEnded(classrooms);
    return this.toEnrollmentResponse(updated);
  }

  /**
   * CORE-11.B01 — a transfer's (or a re-enroll at another school's)
   * portal-access writes: guardian link rows move, one access-change item
   * per portal user, from the student as read.
   */
  private async transferAccessMoves(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    student: Student,
    fromSchoolId: string,
    toSchoolId: string,
  ) {
    const { studentId } = student;
    // A guardian linked before link rows existed (CORE-5.B03) has none to move;
    // their access still moves through the access-change item.
    const linked = new Set<string>();
    for (const userId of new Set((student.guardians ?? []).map((g) => g.userId).filter((id): id is string => !!id))) {
      if (await this.dynamoDBClient.getItem(client, tenantId, EntityKeyBuilder.guardianLink(userId, studentId))) linked.add(userId);
    }
    return transferAccessItems(this.dynamoDBClient.getTableName(), tenantId, student, fromSchoolId, toSchoolId, new Date(), linked);
  }

  /**
   * CORE-11.B01 (POL-05) — with `guardianAccessLifecycle` on, a withdrawal
   * or graduation ends portal access once the POL-05 window closes: an expiry
   * item due then re-checks the student. The status change has already been
   * written, so a failure to schedule is logged and counted, not thrown.
   */
  async scheduleAccessExpiry(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    studentId: string,
    schoolId: string,
    reason: 'withdrawn' | 'graduated',
    effectiveDate: string,
  ): Promise<void> {
    if ((await flag('academics', 'guardianAccessLifecycle')) !== 'on') return;
    try {
      await this.dynamoDBClient.putItem(client, accessExpiryItem(tenantId, { studentId, schoolId, reason }, effectiveDate), 'attribute_not_exists(entityKey)');
    } catch (err: unknown) {
      this.logger.error({ action: 'access_expiry.schedule_failed', reason, error: err instanceof Error ? err.message : String(err) });
      recordCoreMetric('AccessExpiryScheduleFailed', { Service: 'academics', reason });
    }
  }

  /**
   * 5.2 Close all open enrollments for a completed academic year.
   * Sets exitWithdrawDate to the provided lastDayOfSchool and
   * exitWithdrawTypeDescriptor to 'End of school year'. Unlike a mid-year
   * exit it leaves the classroom memberships active: the year's rosters
   * (read on isActive) still carry its results and report cards, and the
   * classrooms end with the year.
   */
  async closeAcademicYearEnrollments(
    schoolId: string,
    academicYearId: string,
    lastDayOfSchool: string,
    context: RequestContext,
    opts: { dryRun?: boolean } = {},
  ): Promise<CloseYearResult> {
    this.logger.debug(`closeAcademicYearEnrollments: entry, schoolId=${schoolId}, yearId=${academicYearId}, lastDayOfSchool=${lastDayOfSchool}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Validate academic year exists and is in a closeable status
    const identityCtx = { tenantId: context.tenantId, jwtToken: context.jwtToken };
    const years = await this.identityClient.getAcademicYears(schoolId, identityCtx as any);
    const year = years.find(y => y.yearId === academicYearId);
    if (!year) {
      throw new NotFoundException(`Academic year ${academicYearId} not found`);
    }
    if (year.status !== 'active' && year.status !== 'completed') {
      throw new BadRequestException(
        `Academic year must be in 'active' or 'completed' status to close. Current: ${year.status}`,
      );
    }

    const listed = await readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId);

    const now = new Date().toISOString();
    let closed = 0;
    let alreadyClosed = 0;
    let errors = 0;
    let undecided = 0;
    const outcomes: CloseYearOutcome[] = [];

    for (const row of listed) {
      if (row.status !== 'enrolled') {
        alreadyClosed++;
        continue;
      }

      try {
        const sk = EntityKeyBuilder.enrollment(schoolId, academicYearId, row.studentId);
        // GSI1 lags the table: guard on the association as it is now.
        const enrollment = await this.dynamoDBClient.getItem<Enrollment>(client, context.tenantId, sk, true);
        if (!enrollment || enrollment.status !== 'enrolled') {
          alreadyClosed++;
          continue;
        }
        // W1C-2.5 (#1554) — a dry run lists the association it would graduate and writes nothing.
        if (opts.dryRun) {
          closed++;
          if (!enrollment.promotionDecision) undecided++;
          outcomes.push({
            enrollmentId: enrollment.enrollmentId,
            studentId: enrollment.studentId,
            ...(enrollment.studentName && { studentName: enrollment.studentName }),
            ...(enrollment.gradeLevel && { gradeLevel: enrollment.gradeLevel }),
            status: 'graduated',
            ...(enrollment.promotionDecision && { promotionDecision: enrollment.promotionDecision }),
          });
          continue;
        }
        // ACAD-QA-1 — the year-end graduation is the same exit transition; an association exited meanwhile counts as an error and a re-run skips it.
        const { Update } = exitAssociation(this.dynamoDBClient.getTableName(), context.tenantId, sk, enrollment, {
          status: 'graduated', exitDate: lastDayOfSchool, exitType: YEAR_END_EXIT_TYPE, now, by: context.userId,
        });
        await this.dynamoDBClient.updateItem(
          client, context.tenantId, sk, Update.UpdateExpression, Update.ExpressionAttributeValues, Update.ConditionExpression, Update.ExpressionAttributeNames,
        );
        closed++;
        if (!enrollment.promotionDecision) undecided++;

        // Audit trail (fire-and-forget per record)
        this.appendAuditEntry(
          client, context.tenantId, sk, 'YEAR_END_CLOSURE',
          { exitWithdrawDate: lastDayOfSchool, exitWithdrawTypeDescriptor: YEAR_END_EXIT_TYPE },
          context,
        ).catch(() => {});
      } catch (err) {
        this.logger.error(`Failed to close enrollment for student ${row.studentId}: ${err}`);
        errors++;
      }
    }

    if (opts.dryRun) return { closed, alreadyClosed, errors, undecided, dryRun: true, outcomes };
    this.logger.log(
      `Year-end closure: school=${schoolId}, year=${academicYearId}, closed=${closed}, already=${alreadyClosed}, errors=${errors}`,
    );
    // Promote, then close: a closed association takes no promotion decision, so the operator should know how many closed undecided.
    if (undecided > 0) this.logger.warn(`Year-end closure: ${undecided} of ${closed} closed associations had no promotion decision`);

    if (errors === 0 && typeof this.identityClient?.markAcademicYearEnrollmentsClosed === 'function') {
      try {
        await this.identityClient.markAcademicYearEnrollmentsClosed(
          schoolId,
          academicYearId,
          now,
          identityCtx as any,
        );
        return { closed, alreadyClosed, errors, yearCloseStamped: true };
      } catch (err: any) {
        const reason = err?.message ?? String(err);
        this.logger.warn(`Failed to stamp enrollmentsClosedAt on AY ${academicYearId}: ${reason}`);
        return {
          closed,
          alreadyClosed,
          errors,
          yearCloseStamped: false,
          yearCloseStampWarning: `Enrollments closed, but identity could not record enrollmentsClosedAt (${reason}). Retry close or have TenantAdmin complete the year with an override reason.`,
        };
      }
    }

    return { closed, alreadyClosed, errors };
  }

  /**
   * 5.3 Append an audit entry to an enrollment record.
   */
  private async appendAuditEntry(
    client: any,
    tenantId: string,
    sk: string,
    action: string,
    details: Record<string, unknown>,
    context: RequestContext,
  ): Promise<void> {
    const entry = {
      action,
      timestamp: new Date().toISOString(),
      userId: context.userId,
      ...details,
    };

    try {
      await this.dynamoDBClient.updateItem(
        client, tenantId, sk,
        'SET auditTrail = list_append(if_not_exists(auditTrail, :emptyList), :entry)',
        {
          ':entry': [entry],
          ':emptyList': [],
        },
      );
    } catch (err) {
      this.logger.error(`Failed to append audit entry: ${err}`);
    }
  }

  /**
   * 5.4 Export enrollments for a school/year as CSV-ready data.
   */
  async exportEnrollments(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
  ): Promise<string> {
    this.logger.debug(`exportEnrollments: entry, schoolId=${schoolId}, yearId=${academicYearId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const result = await this.dynamoDBClient.queryGSI<Enrollment>(
      client, 'GSI1',
      GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      `ENROLLMENT#${academicYearId}`,
      'begins_with',
      'entityType = :entityType',
      { ':entityType': 'ENROLLMENT' },
      undefined, 5000,
    );

    const headers = [
      'studentId', 'studentName', 'gradeLevel', 'enrollmentDate', 'enrollmentType',
      'status', 'entryTypeDescriptor', 'residencyStatusDescriptor',
      'exitWithdrawDate', 'exitWithdrawTypeDescriptor',
      'primarySchool', 'fullTimeEquivalency', 'repeatGradeIndicator', 'notes',
    ];

    const rows = result.items.map((e) =>
      headers.map((h) => csvCell((e as any)[h])).join(',')
    );

    return [headers.join(','), ...rows].join('\n');
  }

  /**
   * Convert Enrollment entity to response DTO using mapper
   */
  private toEnrollmentResponse(enrollment: Enrollment, scope?: { type: string }): EnrollmentResponseDto {
    const dto = enrollmentEntityToDto(enrollment);
    // A guardian or student reads without the school's notes.
    return scope?.type === 'student' ? withoutStaffNotes(dto) : dto;
  }
}

