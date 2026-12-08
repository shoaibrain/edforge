import { createHash, randomUUID } from 'crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { AdmissionDto, AdmissionResponseDto } from '@aibrains/shared-types';
import type { AcademicAuditEvent } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { createFamilyEntity, createFamilyMemberEntity, type FamilyEntity, type FamilyMemberEntity } from '../common/entities/family.entity';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { StudentsService } from './students.service';
import { assertTransactionFits } from './contacts/contact-rows';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Part = 'student' | 'outbox' | 'enrollment' | 'studentUpdate' | 'family' | 'member' | 'contacts';

/** A UUID derived from the admission's request id, so a retry names the same rows. */
export function stableId(tenantId: string, requestId: string, part: string): string {
  const h = createHash('sha256').update(`${tenantId}\u0000admission\u0000${requestId}\u0000${part}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const CONFLICTS: Record<Part, { code: string; message: string }> = {
  student: { code: 'ADMISSION_ALREADY_MADE', message: 'This admission was already made' },
  outbox: { code: 'ADMISSION_ALREADY_MADE', message: 'This admission was already made' },
  enrollment: { code: 'REENROLL_SAME_YEAR', message: 'The student was enrolled for this year meanwhile' },
  studentUpdate: { code: 'STUDENT_CHANGED', message: 'The student record changed meanwhile; read it again and retry' },
  family: { code: 'FAMILY_CHANGED', message: 'The family was removed or changed meanwhile' },
  member: { code: 'STUDENT_IN_OTHER_FAMILY', message: 'The student joined a family meanwhile' },
  contacts: { code: 'STUDENT_CHANGED', message: 'A linked guardian record changed meanwhile; read it again and retry' },
};

/**
 * ACAD-5.B08 (#1259, ADR-07, ADR-08) — `POST …/years/:yearId/admissions`.
 * The student with guardians (or, with `reEnrollStudentId`, the returning
 * student's re-enrollment from 5.B04), the year's StudentSchoolAssociation,
 * the family membership (an existing family of the school, or a new one),
 * the guardians' queued portal provisioning (CORE-5.B07 outbox; no login is
 * made at registration, CORE-11.B06) and the audit row commit in one
 * transaction, or nothing does. A new student whose duplicate check finds a
 * likely match is refused until the caller confirms it is a new child.
 */
@Injectable()
export class AdmissionsService {
  private readonly logger = new Logger(AdmissionsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly students: StudentsService,
    private readonly enrollments: EnrollmentService,
  ) {}

  async admit(schoolId: string, academicYearId: string, dto: AdmissionDto, context: RequestContext): Promise<AdmissionResponseDto> {
    if (dto.student && dto.student.schoolId !== schoolId) {
      throw new BadRequestException({ code: 'SCHOOL_MISMATCH', message: 'student.schoolId must be the school in the path', meta: { field: 'student.schoolId' } });
    }
    if (dto.family && process.env.FAMILY_GROUPS_ENABLED === 'false') {
      throw new BadRequestException({ code: 'FAMILY_GROUPS_DISABLED', message: 'Families are turned off for this tenant; admit without a family', meta: { field: 'family' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'ADMISSION_SCHOOL_ONLY', message: 'Admission is made by school-wide staff', meta: { schoolId } });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const ids = dto.requestId
      ? {
        studentId: dto.reEnrollStudentId ?? stableId(context.tenantId, dto.requestId, 'student'),
        enrollmentId: stableId(context.tenantId, dto.requestId, 'enrollment'),
        familyId: stableId(context.tenantId, dto.requestId, 'family'),
        mutationId: `admission:${dto.requestId}`,
      }
      : undefined;
    if (ids) {
      const done = await this.alreadyMade(client, context, schoolId, academicYearId, ids.studentId, ids.enrollmentId, dto);
      if (done) return done;
    }

    const now = new Date().toISOString();
    const items: TransactItem[] = [];
    const parts: Part[] = [];
    const push = (part: Part, ...add: TransactItem[]) => { items.push(...add); add.forEach(() => parts.push(part)); };
    const table = this.dynamoDBClient.getTableName();

    let student: Student;
    let enrollment: Enrollment;
    let event: AcademicAuditEvent;
    let after: () => Promise<void>;
    if (dto.reEnrollStudentId) {
      const plan = await this.enrollments.planReEnroll(client, schoolId, academicYearId, dto.reEnrollStudentId, {
        gradeLevel: dto.enrollment.gradeLevel, entryDate: dto.enrollment.enrollmentDate, enrollmentType: 'returning',
        previousSchoolName: dto.enrollment.previousSchoolName, notes: dto.enrollment.notes,
      }, context, now, ids && { enrollmentId: ids.enrollmentId, mutationId: ids.mutationId });
      push('enrollment', plan.items[0]);
      push('studentUpdate', ...plan.items.slice(1));
      ({ student, enrollment, event } = plan);
      after = plan.finish;
    } else {
      await this.refuseLikelyDuplicate(dto, schoolId, context);
      const plan = await this.students.planStudent(dto.student!, context, undefined, { studentId: ids?.studentId });
      const built = await this.enrollments.buildEnrollment(
        { ...dto.enrollment, studentId: plan.student.studentId, schoolId, academicYearId },
        plan.student, client, context, now, ids?.enrollmentId,
      );
      student = { ...plan.student, status: 'active', currentGradeLevel: built.enrollment.gradeLevel, enrollmentDate: built.entryDate };
      enrollment = built.enrollment;
      push('student', { Put: { TableName: table, Item: student, ConditionExpression: 'attribute_not_exists(entityKey)' } });
      push('outbox', ...(plan.queued ?? []).map((item) => this.students.outboxPut(item) as TransactItem));
      push('contacts', ...plan.contactItems);
      push('enrollment', { Put: { TableName: table, Item: enrollment, ConditionExpression: 'attribute_not_exists(entityKey)' } });
      event = {
        schoolId,
        action: 'STUDENT_ADMITTED',
        target: { type: 'Student', id: student.studentId },
        after: { status: 'active', gradeLevel: enrollment.gradeLevel, academicYearId, enrollmentId: enrollment.enrollmentId, entryDate: built.entryDate },
        ...(ids && { mutationId: ids.mutationId }),
      };
      after = async () => {
        await this.students.afterStudentCreated(student, plan.guardians, plan.queued, dto.student!, context);
        await this.enrollments.announceEnrollment(enrollment, student, built.year, context);
      };
    }

    const familyId = dto.family ? await this.familyItems(client, context, schoolId, student, dto, ids?.familyId, push) : undefined;
    if (familyId) event = { ...event, after: { ...event.after, familyId } };

    assertTransactionFits(items.length + 1, student.studentId);
    let outcome: 'committed' | 'already-recorded';
    try {
      outcome = await this.audit.commit(client, context, items, [event]);
    } catch (error) {
      throw this.conflict(error, parts, student.studentId) ?? error;
    }
    if (outcome === 'committed') await after();
    this.logger.log(`admission: studentId=${student.studentId} enrollmentId=${enrollment.enrollmentId} family=${familyId ? 'yes' : 'no'} outcome=${outcome}`);
    return {
      studentId: student.studentId,
      studentNumber: student.studentNumber,
      enrollmentId: enrollment.enrollmentId,
      ...(familyId && { familyId }),
      outcome: dto.reEnrollStudentId ? 're-enrolled' : 'admitted',
    };
  }

  /** ADR-08: an ambiguous match needs the caller's explicit choice; the refusal names records, never another child's details. */
  private async refuseLikelyDuplicate(dto: AdmissionDto, schoolId: string, context: RequestContext): Promise<void> {
    if (dto.confirmNewStudent) return;
    const s = dto.student!;
    const phones = (s.guardians ?? []).flatMap((g) => [g.phone, g.alternatePhone]).filter((p): p is string => !!p);
    const matches = (await this.students.checkDuplicateDetailed(s.firstName, s.lastName, s.dateOfBirth, schoolId, context, { guardianPhones: phones }))
      .filter((m) => m.confidence !== 'low');
    if (!matches.length) return;
    throw new ConflictException({
      code: 'ADMISSION_POSSIBLE_DUPLICATE',
      message: 'A record may already exist for this child: re-enroll it (reEnrollStudentId), or confirm a new student (confirmNewStudent)',
      meta: { matches: matches.map((m) => ({ studentId: m.student.studentId, confidence: m.confidence, reasonCodes: m.reasons, status: m.student.status })) },
    });
  }

  private async familyItems(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    student: Student,
    dto: AdmissionDto,
    stableFamilyId: string | undefined,
    push: (part: Part, ...items: TransactItem[]) => void,
  ): Promise<string> {
    const family = dto.family!;
    const table = this.dynamoDBClient.getTableName();
    let familyId: string;
    if ('familyId' in family) {
      familyId = family.familyId;
      const row = await this.dynamoDBClient.getItem<FamilyEntity>(client, context.tenantId, EntityKeyBuilder.family(familyId));
      if (!row || !row.isActive || row.schoolId !== schoolId) {
        throw new NotFoundException({ code: 'FAMILY_NOT_FOUND', message: 'No such family at this school', meta: { familyId } });
      }
      push('family', {
        ConditionCheck: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.family(familyId) },
          ConditionExpression: 'isActive = :true AND schoolId = :school',
          ExpressionAttributeValues: { ':true': true, ':school': schoolId },
        },
      });
    } else {
      familyId = stableFamilyId ?? randomUUID();
      const row = createFamilyEntity(context.tenantId, familyId, schoolId, { ...family.create, createdBy: context.userId });
      push('family', { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } });
    }

    if (dto.reEnrollStudentId) {
      const current = await this.liveFamilyOf(client, context.tenantId, student.studentId);
      if (current === familyId) {
        return familyId;
      }
      if (current) {
        throw new ConflictException({ code: 'STUDENT_IN_OTHER_FAMILY', message: 'The returning student already belongs to another family', meta: { familyId: current } });
      }
    }
    const member = createFamilyMemberEntity(context.tenantId, familyId, student.studentId, {
      studentName: `${student.firstName} ${student.lastName}`.trim(),
      relationshipNote: family.relationshipNote,
      addedBy: context.userId,
    });
    push('member', { Put: { TableName: table, Item: member, ConditionExpression: 'attribute_not_exists(entityKey)' } });
    return familyId;
  }

  /** The family a student belongs to now: a member row whose family is still active. */
  private async liveFamilyOf(client: DynamoDBDocumentClient, tenantId: string, studentId: string): Promise<string | undefined> {
    const rows = await this.dynamoDBClient.queryGSI2<FamilyMemberEntity>(client, studentId, 'FAMILY#', 'begins_with');
    for (const row of rows.items) {
      const family = await this.dynamoDBClient.getItem<FamilyEntity>(client, tenantId, EntityKeyBuilder.family(row.familyId));
      if (family?.isActive) return family.familyId;
    }
    return undefined;
  }

  /** A retry of an admission that committed: the same answer, nothing written again. */
  private async alreadyMade(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
    studentId: string,
    enrollmentId: string,
    dto: AdmissionDto,
  ): Promise<AdmissionResponseDto | undefined> {
    const enrollment = await this.dynamoDBClient.getItem<Enrollment>(client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId));
    if (enrollment?.enrollmentId !== enrollmentId) return undefined;
    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    const familyId = dto.family ? await this.liveFamilyOf(client, context.tenantId, studentId) : undefined;
    return {
      studentId,
      studentNumber: student?.studentNumber ?? '',
      enrollmentId,
      ...(familyId && { familyId }),
      outcome: dto.reEnrollStudentId ? 're-enrolled' : 'admitted',
    };
  }

  private conflict(error: unknown, parts: Part[], studentId: string): ConflictException | undefined {
    const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
    if (cancelled?.name !== 'TransactionCanceledException') return undefined;
    const at = parts.findIndex((_, i) => cancelled.CancellationReasons?.[i]?.Code === 'ConditionalCheckFailed');
    if (at < 0) return undefined;
    const { code, message } = CONFLICTS[parts[at]];
    return new ConflictException({ code, message, meta: { studentId } });
  }
}
