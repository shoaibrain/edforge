/**
 * Students Service - Student management
 * 
 * ARCHITECTURE: Uses application-level tenant isolation.
 * All queries use tenantId from JWT context as partition key.
 * School validation requires Identity service call.
 */

import { loadContactBlock, type ContactBlock } from '../messaging/contact-block';
import { createHash } from 'crypto';
import { PeopleTagsService } from '../people-tags/people-tags.service';
import { PeopleGroupsService } from '../people-tags/people-groups.service';
import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Inject,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { maskEmail } from '@app/logger';
import { PlatformStudentCapReader, StudentCapGate } from '@app/auth';
import { guardianLinkTransaction } from './guardian-link-transaction';
import { associationPortalItems } from './contacts/association-link';
import { contactLoginClears } from './contacts/contact-login';
import { guardianUnlinkedItem } from './guardian-unlinked';
import { guardianGrantItem } from './portal-access-lifecycle';
import { createGuardianLink } from '../common/entities/guardian-link.entity';
import { guardianLinkFields } from '../common/mappers/student.mapper';
import { GENERIC_IMPORT_MAX_ROWS, GENERIC_IMPORT_SYNC_MAX_ROWS, type GenericImportResultDto } from '@aibrains/shared-types';
import type { CreateStudentLoginDto, DuplicateCandidateGroupDto, DuplicateCandidateGroupWithSectionDto, DuplicateDismissDto, DuplicateDismissResponseDto, StudentTestRecordDto, GuardianLinkResultDto, HistoricalStudentDto, StudentListInclude, StudentDocumentType, StudentListSectionDto, StudentListSort, StudentLoginResultDto } from '@aibrains/shared-types';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { JobRunner } from '../common/services/job-runner';
import { flag, flaggedRefusal, GUARDIAN_PROVISION_SCOPE, recordIamFailure, versionConflictOr, VERSION_CONFLICT, versionGuard, versionGuardIfOn, withGuard, type OutboxItem, type AcademicAuditEvent, academicFlag, academicFlagOn, localIsoDate, asked } from '@app/common-utils';
import { refuseStudentLoginEmails } from './student-login-email';
import { provisionItems } from './guardian-portal-provisioning';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService, RequestScopedSchoolCache, type AcademicYearResponse } from '../common/services/identity-client.service';
import {
  Student,
  createStudentEntity,
  Guardian,
} from '../common/entities/student.entity';
import { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { CourseSection } from '../common/entities/course.entity';
import { 
  EntityKeyBuilder, 
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateStudentDto,
  UpdateStudentDto,
  StudentResponseDto,
  StudentListItemDto,
  StudentListItemLimitedDto,
  StudentProfileResponseDto,
  StudentDescriptorPatchDto,
  IemisAuditEventPayload,
} from '@aibrains/shared-types';
import { IemisAuditLogger } from '../common/services/iemis-audit-logger.service';
import {
  buildFullName,
  studentEntityToDto,
  forPortalReader,
  RESTRICTED_CONTACT_FIELDS,
  withoutContactDetails,
  forStaffReader,
  studentListItemForRole,
  studentEntityToProfileDto,
  staffWithheldFields,
  createStudentDtoToEntity,
  updateStudentDtoToEntity,
} from '../common/mappers';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { SectionsService } from '../sections/sections.service';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { classSectionOf } from './class-section';
import { AttendanceService } from '../attendance/attendance.service';
import { StudentIdService } from './student-id.service';
import { IemisImportJobsService } from './iemis-import-jobs.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { rosterMatchesSearch } from './student-search';
import { primaryGuardianPhone, seesFullContact, NO_CONTACT_KEEPERS } from './guardian-directory';
import { RECORD_FIELDS, healthChanged, readableRecordFields, withoutFields } from './health-fields';
import { compareStudents, listFingerprint } from './student-list-order';
import { buildStudentPresence, presenceUserIds, type StudentPresenceDto } from './student-presence';
import { byConfidence, matchStudent, type MatchConfidence, type MatchReasonCode, type StudentMatch } from './student-matching';
import { duplicateDismissalPrefix, duplicateGroups, duplicatePairKey } from './duplicate-candidates';
import { documentTypesByStudent, type DocumentPresenceRow } from './student-document-types';
import { classifyGenericRows, classroomIndex, genericImportResult, genericJobCounts, returningMatch, type ClassifiedRow } from './generic-import';
import type { IemisImportJob } from '../common/entities/iemis-import-job.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import {
  clampLimit, decodeKey, encodeKey, forEachQueryPage, gsiItemKey, gsiKeyNames,
  queryEveryPage, queryMatches, searchTerm as toSearchTerm,
} from '@app/common-utils';
import {
  transformIemisRow,
  IemisRow,
  IemisFinding,
  IemisTransformResult,
} from './iemis-transform';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { withPrimaryGuardian } from './primary-guardian';
import { sameGuardian } from './student-merge';
import { ContactsService, type GuardianPlan } from './contacts/contacts.service';
import { assertTransactionFits, type TransactItem as ContactTransactItem } from './contacts/contact-rows';

// Type alias for backward compatibility with controller
export type StudentProfileDto = StudentProfileResponseDto;

/**
 * CORE-11.B07 (POL-12) for the portal list: a contact-restricted guardian's
 * phone is not the reader's to know, so neither is whether one exists.
 */
const splitList = (value: string | undefined): string[] =>
  [...new Set((value ?? '').split(',').map((v) => v.trim()).filter(Boolean))];

const rosterFilterKey = (f: { sectionId?: string; absentToday?: boolean; backToday?: boolean; tagId?: string; groupId?: string } | undefined): Record<string, string | undefined> => ({
  sectionId: splitList(f?.sectionId).sort().join(',') || undefined,
  tagId: splitList(f?.tagId).sort().join(',') || undefined,
  groupId: f?.groupId || undefined,
  absentToday: f?.absentToday ? '1' : undefined,
  backToday: f?.backToday ? '1' : undefined,
});

function withoutRestrictedPhoneFlags<T extends StudentListItemDto | StudentListItemLimitedDto>(item: T, student: Student, readerUserId: string): T {
  if (!item.guardians?.length) return item;
  const guardians = item.guardians.map((g, i) => {
    const stored = student.guardians?.[i];
    if (!stored?.contactRestricted || stored.userId === readerUserId) return g;
    const hidden = { ...g };
    delete hidden.hasPhone;
    return hidden;
  });
  return { ...item, guardians };
}

const DUPLICATE_DISMISS_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
type GuardianPhoneView = 'full' | 'masked' | undefined;

/** Statuses of a student who has left the school. */
const LEFT_STATUSES = new Set(['withdrawn', 'transferred', 'graduated', 'inactive']);
const TERMINAL_ENROLLMENT_STATUSES = new Set(['withdrawn', 'transferred', 'graduated', 'expelled', 'completed']);

/** Loop guard for `countStudentsByGrade`: 100 pages of 1,000 rows. */
const GRADE_COUNT_MAX_PAGES = 100;

/** Short-TTL bounded cache for school-wide SECTION# + SEC_ENROLL# reads across paginated list calls. */
const SCHOOL_SECTIONS_CACHE_TTL_MS = 60_000;
const SCHOOL_SECTIONS_CACHE_MAX_SIZE = 50;

/**
 * Sanitize a student descriptor value before it lands in an audit-event row.
 *
 * Descriptor URIs, booleans, and the scholarshipCategory string are safe as
 * they encode category membership only. `disabilities[].notes` is free-form
 * teacher-entered text that may reference medical details and MUST NOT leak
 * into an append-only audit log (privacy / FERPA alignment). We strip the
 * field, preserving only the `descriptor` URI.
 */
function sanitizeForAudit(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object' && 'descriptor' in (item as Record<string, unknown>)) {
        return { descriptor: (item as Record<string, unknown>).descriptor };
      }
      return sanitizeForAudit(item);
    });
  }
  return value;
}

const GROUP_NAMES: Record<string, string> = {
  ...Object.fromEntries(['ethnicity', 'ethnicityDescriptor', 'primaryLanguage', 'homeLanguage', 'languageDescriptor', 'motherTongueDescriptor', 'countryOfBirth'].map((key) => [key, 'demographics'])),
  scholarshipCategory: 'scholarship',
  scholarshipAmountNpr: 'scholarship',
  belowPovertyLine: 'povertyStatus',
};
/** What a reply calls the keys it left out: a record field by its own key, the rest by group. */
const withheldNames = (keys: string[]): string[] => [...new Set(keys.map((key) => GROUP_NAMES[key] ?? key))];

/** What a write sent and did not save, by name only, so no page shows it as saved. */
const notSavedNames = (sent: object, hidden: string[]): { notSavedFields?: string[] } => {
  const names = hidden.filter((field) => (sent as Record<string, unknown>)[field] !== undefined);
  return names.length ? { notSavedFields: withheldNames(names) } : {};
};

/** What decides one caller's copy of a student record: `recordScope` is absent where care records stay closed. */
type RecordReader = { recordScope: DataScope | undefined; scopeRole: string | undefined; portal: boolean };

const CONTACT_RESTRICTED = 'CONTACT_RESTRICTED';
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

@Injectable()
export class StudentsService {
  private readonly logger = new Logger(StudentsService.name);
  private readonly schoolSectionsCache = new Map<
    string,
    { sections: CourseSection[]; enrollments: SectionEnrollment[]; cachedAt: number }
  >();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly studentIdService: StudentIdService,
    private readonly dataScopeService: DataScopeService,
    @Inject(forwardRef(() => EnrollmentService))
    private readonly enrollmentService: EnrollmentService,
    @Inject(forwardRef(() => AttendanceService))
    private readonly attendanceService: AttendanceService,
    private readonly iemisAuditLogger: IemisAuditLogger,
    private readonly iemisImportJobsService: IemisImportJobsService,
    @Optional() private readonly auditService?: AcademicAuditService,
    @Optional() private readonly contactsService?: ContactsService,
    @Optional() @Inject(forwardRef(() => SectionsService))
    private readonly sectionsService?: SectionsService,
    @Optional() @Inject(forwardRef(() => SectionEnrollmentService))
    private readonly sectionEnrollmentService?: SectionEnrollmentService,
    // #1948 — tag and group list filters.
    @Optional() private readonly peopleTags?: PeopleTagsService,
    @Optional() private readonly peopleGroups?: PeopleGroupsService,
  ) {}

  private outboxInstance?: AcademicsOutbox;
  private studentCapGateInstance?: StudentCapGate;

  private get studentCapGate(): StudentCapGate {
    return (this.studentCapGateInstance ??= new StudentCapGate(
      new PlatformStudentCapReader((tenantId, bearer) => this.dynamoDBClient.getClient(tenantId, bearer)),
      'StudentCap',
    ));
  }
  private jobRunnerInstance?: JobRunner;

  get outbox(): AcademicsOutbox {
    return (this.outboxInstance ??= new AcademicsOutbox(this.dynamoDBClient));
  }

  set outbox(outbox: AcademicsOutbox) {
    this.outboxInstance = outbox;
  }

  get jobRunner(): JobRunner {
    return (this.jobRunnerInstance ??= new JobRunner(this.dynamoDBClient));
  }

  set jobRunner(runner: JobRunner) {
    this.jobRunnerInstance = runner;
  }

  /**
   * CORE-5.B14 (LC-14) — one outbox item per deleted guardian link row, to
   * ride the delete's transaction; the worker publishes `GuardianUnlinked`.
   */
  /**
   * CORE-11.B02 (LC-13) — whether any of the student's section enrollments in
   * this tenant is active. Reads every page: a `Limit` applies before the
   * filter, so `Limit: 1` saw only the first row and missed an active one
   * behind an inactive one. GSI2's key is the bare student id, shared across
   * tenants, so the tenant is filtered too (CORE-1.B07).
   */
  private async hasActiveSectionEnrollment(client: DynamoDBDocumentClient, tenantId: string, studentId: string): Promise<boolean> {
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<{ isActive?: boolean }>(
        client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
        'isActive = :isActive AND tenantId = :tenantId', { ':isActive': true, ':tenantId': tenantId },
        undefined, 100, true, startKey,
      );
      if (page.items.length > 0) return true;
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);
    return false;
  }

  private unlinkedItems(tenantId: string, schoolId: string, studentId: string, userIds: Iterable<string>): OutboxItem[] {
    return [...userIds].map((userId) => guardianUnlinkedItem(tenantId, { userId, schoolId, studentId }));
  }

  /**
   * CORE-5.B07 — the outbox items that provision these guardians' portal
   * accounts; none when the job context cannot be signed (no key
   * configured), in which case the caller provisions inline.
   */
  private async guardianProvisioning(
    studentId: string,
    schoolId: string,
    guardians: Guardian[],
    context: RequestContext,
  ): Promise<OutboxItem[] | undefined> {
    let allowed: Guardian[];
    try {
      allowed = await this.openToInvite(guardians, context.tenantId);
    } catch (err: unknown) {
      this.logger.error(`portal provisioning: "no contact" could not be checked, nobody invited (${err instanceof Error ? err.message : String(err)})`);
      return [];
    }
    try {
      const job = this.jobRunner.issue(context, [GUARDIAN_PROVISION_SCOPE]);
      return provisionItems(context.tenantId, studentId, schoolId, allowed, job);
    } catch (err: unknown) {
      this.logger.error(`portal provisioning: cannot queue (${err instanceof Error ? err.message : String(err)}); provisioning inline`);
      return undefined;
    }
  }

  /** Guardians asking for a login who are not marked "no contact" on any child. A marked one records why on their entry. */
  private async openToInvite(guardians: Guardian[], tenantId: string): Promise<Guardian[]> {
    if (!guardians.some((g) => g.portalIntent && g.email)) return guardians;
    const block = await loadContactBlock(this.dynamoDBClient, tenantId);
    return guardians.filter((g) => {
      if (!g.portalIntent || !block.person(g)) return true;
      g.linkStatus = 'failed';
      g.linkFailureCode = CONTACT_RESTRICTED;
      this.logger.warn({ action: 'guardian.invite_withheld', reason: CONTACT_RESTRICTED, guardianId: g.guardianId });
      return false;
    });
  }

  /**
   * Create a new student
   * 
   * VALIDATION: Validates school exists in Identity service before creation
   * What would be the other checkeks and validations that we need to do before creating a student?
   * what happens if the student already exists?
   * What happens if School does not exist?
   */
  /**
   * POST /students: the same request from the same person within ten minutes
   * (a double tap, a resend) answers with the student the first one made.
   */
  async createStudentOnce(createStudentDto: CreateStudentDto, context: RequestContext): Promise<StudentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = `STUDENT_CREATE#${createHash('sha256').update(`${context.userId}|${canonical(createStudentDto)}`).digest('hex')}`;
    let replaced: string | undefined;
    const made = async (): Promise<StudentResponseDto | undefined> => {
      const lock = await this.dynamoDBClient.getItem<{ studentId: string; expiresAt: string }>(client, context.tenantId, entityKey, true);
      if (!lock || lock.expiresAt <= new Date().toISOString()) return undefined;
      const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(lock.studentId), true);
      if (student && student.status !== 'inactive') return this.toStudentResponse(student, context);
      replaced = lock.studentId;
      return undefined;
    };
    const earlier = await made();
    if (earlier) return earlier;
    try {
      return await this.createStudent(createStudentDto, context, undefined, (studentId) => ({
        Put: {
          TableName: this.dynamoDBClient.getTableName(),
          Item: {
            tenantId: context.tenantId, entityKey, entityType: 'STUDENT_CREATE', studentId,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), ttl: Math.floor(Date.now() / 1000) + 86_400,
          },
          ConditionExpression: `attribute_not_exists(entityKey) OR expiresAt <= :now${replaced ? ' OR studentId = :replaced' : ''}`,
          ExpressionAttributeValues: { ':now': new Date().toISOString(), ...(replaced && { ':replaced': replaced }) },
        },
      }));
    } catch (error) {
      // The other copy of this request may have won while this one was being checked.
      const winner = await made();
      if (winner) return winner;
      throw error;
    }
  }

  async createStudent(
    createStudentDto: CreateStudentDto,
    context: RequestContext,
    schoolCache?: RequestScopedSchoolCache,
    once?: (studentId: string) => ContactTransactItem,
  ): Promise<StudentResponseDto> {
    this.logger.debug(`createStudent: entry, schoolId=${createStudentDto.schoolId}`);
    const { client, student, guardians, queued, contactItems } = await this.planStudent(createStudentDto, context, schoolCache);
    const lock = once ? [once(student.studentId)] : [];

    if (contactItems.length) {
      assertTransactionFits(1 + (queued?.length ?? 0) + contactItems.length + lock.length + 1, student.studentId);
      await this.academicAudit().commit(client, context, [
        { Put: { TableName: this.dynamoDBClient.getTableName(), Item: student } },
        ...(queued ?? []).map((item) => this.outbox.transactPut(item)),
        ...contactItems,
        ...lock,
      ], [contactsEvent(student, guardians)]);
    } else if (queued?.length || lock.length) {
      await this.dynamoDBClient.transactWrite(client, [
        { Put: { TableName: this.dynamoDBClient.getTableName(), Item: student } },
        ...(queued ?? []).map((item) => this.outbox.transactPut(item)),
        ...lock,
      ]);
    } else {
      await this.dynamoDBClient.putItem(client, student);
    }
    await this.afterStudentCreated(student, guardians, queued, createStudentDto, context);
    return this.toStudentResponse(student, context);
  }

  /**
   * The new student row and its guardians' queued portal provisioning
   * (CORE-5.B07), checked against the school, the student number and the
   * IEMIS id, not yet written. `createStudent` and the ACAD-5.B08 admission
   * write them, each in its own transaction, then call `afterStudentCreated`.
   */
  async planStudent(
    createStudentDto: CreateStudentDto,
    context: RequestContext,
    schoolCache?: RequestScopedSchoolCache,
    ids: { studentId?: string } = {},
  ): Promise<{ client: DynamoDBDocumentClient; student: Student; guardians: Guardian[]; queued: OutboxItem[] | undefined; contactItems: ContactTransactItem[] }> {

    // BASIC CRITICAL: fetch the school from identity service. Two jobs in one call:
    //   1. Existence check (getSchool throws NotFoundException on 404 — fail-closed
    //      by default, unlike the older validateSchoolExists helper which was
    //      fail-open on transient errors).
    //   2. Pull `schoolCode` so `studentNumber` prefixes use the real code
    //      (e.g. `SEBS-2026-00001`) instead of the UUID-slice fallback that
    //      produced `6D0-2026-00001`-style IDs in prod.
    //
    // When `schoolCache` is supplied (bulk-import flows), N calls for the
    // same schoolId collapse to 1 underlying HTTP request.
    const identityContext = {
      tenantId: context.tenantId,
      userId: context.userId,
      jwtToken: context.jwtToken,
      userRole: context.role,
      userName: context.username,
    };
    const school = schoolCache
      ? await schoolCache.getSchool(createStudentDto.schoolId, identityContext)
      : await this.identityClient.getSchool(createStudentDto.schoolId, identityContext);

    // #481 — the IEMIS student ID is NOT required at create.
    //
    // Sprint 1 S1.4 originally rejected any student at an IEMIS-registered
    // school that arrived without one. That enforced a real CEHRD rule at the
    // wrong point in the lifecycle. CEHRD issues the student IEMIS ID *after*
    // Flash I: the intake template marks `student_iemis_id` optional
    // ("blank for new ECED/Grade 1 intakes"), and only Flash II, at year end,
    // marks it required. Student creation happens before Flash I, so the gate
    // demanded an identifier at the one moment it provably cannot exist — and
    // since every PABSON school carries an `emisSchoolCode`, it blocked the
    // largest intake cohort of every school year from being enrolled at all.
    //
    // Enforcement now lives where the rule actually bites: the Flash II
    // generator counts rows missing the ID so the operator can fix them
    // before CEHRD rejects the upload. Recording the ID later is a normal
    // PATCH (#480), write-once once set.
    //
    // A student who *should* already have one — an upper-grade intake or a
    // transfer — is still worth surfacing, so this warns rather than blocks.
    if (school.emisSchoolCode && !createStudentDto.emisStudentId) {
      this.logger.warn(
        `Student created without emisStudentId at an IEMIS-registered school. ` +
          `Expected for new ECED/Grade 1 intakes; CEHRD issues the ID after ` +
          `Flash I. Record it before the Flash II export. ` +
          `tenantId=${context.tenantId} schoolId=${createStudentDto.schoolId} ` +
          `emisSchoolCode=${school.emisSchoolCode} ` +
          `gradeLevel=${createStudentDto.currentGradeLevel} actor=${context.userId}`,
      );
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();
    const studentId = ids.studentId ?? uuid();
    const studentNumber = createStudentDto.studentNumber || await this.studentIdService.generateStudentUniqueId(
      context.tenantId,
      createStudentDto.schoolId,
      school.schoolCode,
      context.jwtToken,
    );

    this.logger.debug(`createStudent: generated studentNumber=${studentNumber}, studentId=${studentId}`);

    // Validate student number uniqueness within the school
    if (createStudentDto.studentNumber) {
      await this.validateStudentNumberUnique(client, context.tenantId, createStudentDto.schoolId, studentNumber);
    }

    // Validate emisStudentId uniqueness within tenant (when provided).
    // GSI7 is the lookup index — see ecs-dynamodb.ts. If the GSI has not yet
    // reached ACTIVE status during a fresh deploy, this query will fail; the
    // IEMIS import pipeline (P0.6) is the only caller that provides this field
    // at scale and runs after GSI7 is ACTIVE.
    if (createStudentDto.emisStudentId) {
      const existing = await this.findByEmisStudentId(
        context.tenantId,
        createStudentDto.emisStudentId,
        context.jwtToken,
      );
      if (existing) {
        throw new ConflictException(
          `Student with emisStudentId=${createStudentDto.emisStudentId} already exists (studentId=${existing.studentId})`,
        );
      }
    }

    // Convert DTO to entity fields using mapper
    const entityData = createStudentDtoToEntity({
      ...createStudentDto,
      enrollmentDate: createStudentDto.enrollmentDate
        || localIsoDate(
          await Promise.resolve(this.identityClient.getTenantTimezone?.(context)).catch((err: unknown) => {
            this.logger.warn(`tenant timezone lookup failed, defaulting enrollmentDate to the UTC date: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          }) ?? null,
        ),
    });

    // Prepare guardians with IDs (from DTO guardians)
    // CORE-5.B07 (GP-02) — the client's hasPortalAccess is a request, stored as
    // portalIntent; hasPortalAccess turns true only when the account is linked.
    const guardians: Guardian[] = withPrimaryGuardian((entityData.guardians || []).map((g) => ({
      ...g,
      guardianId: g.guardianId || uuid(),
      hasPortalAccess: false,
      ...(g.hasPortalAccess === true && { portalIntent: true }),
    })));

    const student = createStudentEntity(
      context.tenantId,
      studentId,
      createStudentDto.schoolId,
      {
        // Explicitly set required fields first
        firstName: createStudentDto.firstName,
        lastName: createStudentDto.lastName,
        dateOfBirth: createStudentDto.dateOfBirth,
        gender: createStudentDto.gender,
        currentGradeLevel: createStudentDto.currentGradeLevel,
        // Then spread optional entity data
        middleName: entityData.middleName,
        preferredName: entityData.preferredName,
        suffix: entityData.suffix,
        stateStudentId: entityData.stateStudentId,
        email: entityData.email,
        phone: entityData.phone,
        phoneType: entityData.phoneType,
        address: entityData.address,
        mailingAddress: entityData.mailingAddress,
        useMailingAddress: entityData.useMailingAddress,
        emergencyContacts: entityData.emergencyContacts,
        medicalInfo: entityData.medicalInfo,
        ...((healthChanged(undefined, entityData.medicalInfo) || healthChanged(undefined, entityData.disabilities)) && (await this.healthStamp(context))),
        specialPrograms: entityData.specialPrograms,
        accommodations: entityData.accommodations,
        ethnicity: entityData.ethnicity,
        primaryLanguage: entityData.primaryLanguage,
        homeLanguage: entityData.homeLanguage,
        countryOfBirth: entityData.countryOfBirth,
        previousSchool: entityData.previousSchool,
        residency: entityData.residency,
        transportRouteId: entityData.transportRouteId,
        fatherName: entityData.fatherName,
        motherName: entityData.motherName,
        notes: entityData.notes,
        // Sprint D0a.4 — Ed-Fi descriptor fields (pass-through from the
        // CreateStudentDto built by the IEMIS transformer in D0a.2). The
        // explicit field list here previously omitted these, which is why
        // the 2026-05-19 dress rehearsal observed null on every descriptor
        // even though the transformer populated them.
        sexDescriptor: entityData.sexDescriptor,
        languageDescriptor: entityData.languageDescriptor,
        motherTongueDescriptor: entityData.motherTongueDescriptor,
        disabilities: entityData.disabilities,
        ethnicityDescriptor: entityData.ethnicityDescriptor,
        isTransferred: entityData.isTransferred,
        belowPovertyLine: entityData.belowPovertyLine,
        scholarshipCategory: entityData.scholarshipCategory,
        scholarshipAmountNpr: entityData.scholarshipAmountNpr,
        hasEcedExperience: entityData.hasEcedExperience,
        // Override with service-specific values
        studentNumber,
        emisStudentId: entityData.emisStudentId,
        guardians,
        primarySchoolId: createStudentDto.schoolId,
        status: 'pending',
        enrollmentDate: undefined,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    await refuseStudentLoginEmails(this.identityClient, createStudentDto.schoolId, guardians.map((g) => g.email), context);
    const contactPlan = await this.contactPlan(client, context, student, [], guardians);
    if (contactPlan) student.guardians = contactPlan.guardians;
    const queued = await this.guardianProvisioning(studentId, createStudentDto.schoolId, student.guardians, context);
    return { client, student, guardians: student.guardians, queued, contactItems: contactPlan?.items ?? [] };
  }

  /**
   * ACAD-5.B07 (#1258.5, POL-A6 recommended default) — a school leader marks
   * or unmarks a test record. The marker is written on the student and on
   * every StudentSchoolAssociation of theirs, with the audit row, in one
   * transaction, so the enrolled counts and the reporting snapshot, which read
   * associations, leave them out. Marking is staged behind `acadTestRecords`
   * (default off); unmarking is always allowed so the flag can be rolled back.
   */
  async setTestRecord(studentId: string, dto: StudentTestRecordDto, context: RequestContext): Promise<StudentResponseDto> {
    if (dto.isTestRecord && !(await academicFlagOn('acadTestRecords', context.tenantId))) {
      throw new ConflictException({ code: 'TEST_RECORDS_DISABLED', message: 'Marking test records is not turned on for this tenant (POL-A6)', meta: { flag: 'acadTestRecords' } });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, dto.schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'TEST_RECORD_SCHOOL_ONLY', message: 'Test records are marked by school leaders', meta: { schoolId: dto.schoolId } });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.primarySchoolId !== dto.schoolId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found at this school', meta: { studentId } });
    }
    if (!!student.isTestRecord === dto.isTestRecord) return this.toStudentResponse(student, context);

    const enrollments = await queryEveryPage<Enrollment>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<Enrollment>(
        client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const guard = await versionGuardIfOn('academics', student);
    const mark = (entityKey: string, versioned: boolean) => {
      const set = `updatedAt = :now${versioned ? ', #version = if_not_exists(#version, :zero) + :inc' : ''}`;
      return {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey },
          UpdateExpression: dto.isTestRecord ? `SET isTestRecord = :true, ${set}` : `REMOVE isTestRecord SET ${set}`,
          ConditionExpression: versioned ? withGuard('attribute_exists(entityKey)', guard) : 'attribute_exists(entityKey)',
          ...(versioned && { ExpressionAttributeNames: { '#version': 'version' } }),
          ExpressionAttributeValues: {
            ':now': now, ...(dto.isTestRecord && { ':true': true }), ...(versioned && { ':zero': 0, ':inc': 1, ...guard?.values }),
          },
        },
      };
    };
    try {
      await this.academicAudit().commit(client, context, [
        mark(EntityKeyBuilder.student(studentId), true),
        ...enrollments.map((e) => mark(e.entityKey, false)),
      ], [{
        schoolId: dto.schoolId,
        action: dto.isTestRecord ? 'STUDENT_TEST_RECORD_MARKED' : 'STUDENT_TEST_RECORD_UNMARKED',
        target: { type: 'Student', id: studentId },
        before: { isTestRecord: !!student.isTestRecord },
        after: { isTestRecord: dto.isTestRecord, associations: enrollments.length },
        ...(dto.reason && { reason: dto.reason }),
      }]);
    } catch (error) {
      const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      if (guard && reasons?.[0]?.Code === 'ConditionalCheckFailed') versionConflictOr(error, guard, 0);
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'STUDENT_CHANGED', message: 'The student record changed meanwhile; read it again and retry', meta: { studentId } });
      }
      throw error;
    }
    this.logger.log(`test record: studentId=${studentId} isTestRecord=${dto.isTestRecord} associations=${enrollments.length}`);
    return this.toStudentResponse({ ...student, isTestRecord: dto.isTestRecord || undefined, updatedAt: now }, context);
  }

  private academicAudit(): AcademicAuditService {
    if (!this.auditService) throw new Error('StudentsService: AcademicAuditService is not provided');
    return this.auditService;
  }

  /**
   * A guardian who signs in changes their email on their account, not here: not on this child's row, nor on a
   * sibling's row sharing the Contact. An invitation not yet taken up stays editable, so a mistyped address can be
   * fixed and relinked; when identity cannot say which it is, the change is refused.
   */
  private async refuseSignedInEmailChange(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    student: Student,
    stored: Map<string, Guardian>,
    next: Guardian[],
  ): Promise<void> {
    const normalised = (email?: string) => email?.trim().toLowerCase() ?? '';
    for (const g of next) {
      const before = stored.get(g.guardianId);
      if (g.email === undefined || normalised(g.email) === normalised(before?.email)) continue;
      if (!before) continue;
      let userId = before.userId;
      if (!userId && before.contactId && this.contactsService && (await this.contactsService.enabled(context.tenantId))) {
        userId = (await this.contactsService.loadContact(client, context.tenantId, before.contactId))?.loginUserId
          ?? (await this.contactsService.linkedRows(client, context.tenantId, before.contactId)).find((r) => r.guardian.userId)?.guardian.userId;
      }
      if (!userId) continue;
      const account = before.email
        ? await this.identityClient.lookupSchoolUser(student.primarySchoolId, normalised(before.email), {
          tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role,
        }).catch(() => null)
        : null;
      // The lookup returns the stored status: 'pending' until the first sign-in.
      if (account?.userId === userId && account.accountStatus === 'pending') continue;
      throw new ConflictException({ code: 'CONTACT_EMAIL_ACCOUNT_OWNED', message: 'A linked guardian signs in with this email; change it on their account', meta: { guardianId: g.guardianId } });
    }
  }

  /** #1625 — the Contact rows a guardian write needs, or nothing when contacts are off or not wired. */
  private async contactPlan(
    client: DynamoDBDocumentClient, context: RequestContext, student: Pick<Student, 'studentId' | 'primarySchoolId'>, before: Guardian[], after: Guardian[],
  ): Promise<GuardianPlan | undefined> {
    if (!this.contactsService || !this.auditService || !(await this.contactsService.enabled(context.tenantId))) return undefined;
    return this.contactsService.planGuardianWrites(client, context, student, before, after);
  }

  /** A queued provisioning item as a TransactWrite Put, for a caller's own transaction (ACAD-5.B08). */
  outboxPut(item: OutboxItem) {
    return this.outbox.transactPut(item);
  }

  /** After the student row committed: dispatch queued provisioning, publish the event, provision portal access. */
  async afterStudentCreated(
    student: Student,
    guardians: Guardian[],
    queued: OutboxItem[] | undefined,
    createStudentDto: CreateStudentDto,
    context: RequestContext,
  ): Promise<void> {
    const studentId = student.studentId;
    if (queued?.length) await Promise.all(queued.map((item) => this.outbox.dispatch(item)));

    this.logger.debug(`createStudent: student persisted, studentId=${studentId}, schoolId=${createStudentDto.schoolId}`);
    this.logger.log(`Student created: ${studentId}`);

    // Publish student created event (non-blocking)
    this.eventsService.publishStudentCreated(
      context.tenantId,
      studentId,
      createStudentDto.schoolId,
      createStudentDto.firstName,
      createStudentDto.lastName,
      createStudentDto.currentGradeLevel,
      student.status,
    ).catch(err => this.logger.error('Failed to publish StudentCreated event', err));

    // Provision portal accounts for guardians with hasPortalAccess (non-blocking).
    // A student login exists only once the school gives one (createStudentLogin).
    this.provisionPortalAccounts(
      studentId,
      createStudentDto.schoolId,
      queued ? [] : guardians,
      context,
    ).catch((err: any) => this.logger.error('Failed to provision portal accounts', err));
  }

  /**
   * Get student by ID
   */
  async getStudent(
    studentId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<StudentResponseDto | HistoricalStudentDto> {
    this.logger.debug(`getStudent: entry, studentId=${studentId}, schoolId=${schoolId || 'not provided'}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const student = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId)
    );

    if (!student) {
      this.logger.debug(`getStudent: not found, studentId=${studentId}`);
      throw new NotFoundException('Student not found');
    }

    // F-19 (FIN-1.15): the student must belong to the school asked about. A
    // school the student transferred from still resolves them, so its
    // statements and receipts keep working.
    let pastEnrollments: Enrollment[] | undefined;
    if (schoolId && student.primarySchoolId && student.primarySchoolId !== schoolId) {
      pastEnrollments = await this.enrollmentsAtSchool(client, context.tenantId, studentId, schoolId);
      if (pastEnrollments.length === 0) {
        this.logger.debug(`getStudent: studentId=${studentId} is not a student of schoolId=${schoolId}`);
        throw new NotFoundException('Student not found');
      }
    }

    // Row-level security: verify student is in user's data scope
    const resolvedSchoolId = schoolId || student.primarySchoolId;
    if (!resolvedSchoolId && context.role !== 'TenantAdmin') {
      throw new NotFoundException('Student not found');
    }
    let portalReader = false;
    let readerScope: DataScope | undefined;
    let scopeRole: string | undefined;
    if (resolvedSchoolId) {
      const scope = await this.dataScopeService.resolveScope(context.userId, resolvedSchoolId, context);
      scopeRole = scope.role;
      const inScope = student.primarySchoolId
        ? this.dataScopeService.isStudentInScope(scope, studentId)
        : await this.dataScopeService.checkStudentInScope(scope, studentId, context);
      if (!inScope) {
        this.logger.debug(`getStudent: studentId=${studentId} out of scope for userId=${context.userId}`);
        throw new NotFoundException('Student not found');
      }
      // A student-level scope is a guardian's or the student's own (portal) view.
      portalReader = scope.type === 'student';
      // A role at a school the student has left does not open their health fields.
      if (!pastEnrollments) readerScope = scope;
    }

    this.logger.debug(`getStudent: found, studentId=${studentId}`);
    // CORE-11.B03 (POL-05) — a school the student left reads the historical
    // view only, behind `historicalStudentView`.
    if (pastEnrollments && (await flag('academics', 'historicalStudentView')) === 'on') {
      return this.historicalView(student, schoolId!, pastEnrollments);
    }
    const view = await this.withMarkElsewhere(this.recordView(studentEntityToDto(student), student, context, { recordScope: readerScope, scopeRole, portal: portalReader }), student, context, portalReader, scopeRole);
    if (portalReader) return view;
    return resolvedSchoolId ? (await this.withEntrySource(client, resolvedSchoolId, context, [view]))[0] : view;
  }

  /**
   * Flag `acadStudentEntrySource`: each row carries how its enrollment of the
   * year at this school began (`admission`, `transfer` or `import`), so a
   * roster import can be told from an admission. Left out when not recorded.
   */
  private async withEntrySource<T extends { studentId: string }>(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
    items: T[],
    academicYearId?: string,
  ): Promise<Array<T & { entrySource?: Enrollment['entrySource'] }>> {
    if (!(await academicFlagOn('acadStudentEntrySource', context.tenantId))) return items;
    const yearId = academicYearId ?? (await this.currentYearId(schoolId, context));
    if (!yearId) return items;
    const enrollments = await queryEveryPage<Enrollment>(async (startKey, limit) => {
      const r = await this.dynamoDBClient.queryGSI<Enrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${yearId}#`, 'begins_with',
        'entityType = :entityType', { ':entityType': 'ENROLLMENT' }, undefined, limit, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 1000);
    const sources = new Map(enrollments.map((e) => [e.studentId, e.entrySource]));
    return items.map((item) => {
      const entrySource = sources.get(item.studentId);
      return entrySource ? { ...item, entrySource } : item;
    });
  }

  /**
   * `GET /academics/students/:id?view=presence`: when the student's linked guardians and own portal
   * account were last active, from the identity service, for a staff reader in scope of the student. Never
   * returns a user id; a parent or the student gets nothing; an identity failure gives an empty answer.
   */

  async getStudentPresence(
    studentId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<StudentPresenceDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) {
      throw new NotFoundException('Student not found');
    }
    if (schoolId && student.primarySchoolId && student.primarySchoolId !== schoolId) {
      throw new NotFoundException('Student not found');
    }
    const resolvedSchoolId = schoolId || student.primarySchoolId;
    if (!resolvedSchoolId) {
      throw new NotFoundException('Student not found');
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, resolvedSchoolId, context);
    if (!this.dataScopeService.isStudentInScope(scope, studentId)) {
      throw new NotFoundException('Student not found');
    }
    if (scope.type === 'student') {
      return { guardians: [] };
    }
    const ids = presenceUserIds(student);
    if (!ids.length) {
      return { guardians: [] };
    }
    try {
      const items = await this.identityClient.getPresence(ids, context);
      return buildStudentPresence(student, items);
    } catch (error) {
      this.logger.warn(
        `Presence lookup failed for student ${studentId}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return { guardians: [] };
    }
  }

  /**
   * Whether the student has any enrollment, past or present, at the school
   * (GSI2: studentId → ENROLLMENT#…; one page of 100, as
   * EnrollmentService.getStudentEnrollmentHistory reads it).
   */
  /**
   * The student's enrollments at one school, every page, in this tenant only
   * (GSI2's key is the bare student id, shared across tenants: CORE-1.B07).
   */
  private async enrollmentsAtSchool(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    studentId: string,
    schoolId: string,
  ): Promise<Enrollment[]> {
    const found: Enrollment[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<Enrollment>(
        client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with',
        'tenantId = :tenantId AND schoolId = :schoolId', { ':tenantId': tenantId, ':schoolId': schoolId },
        undefined, 100, false, startKey,
      );
      found.push(...page.items.filter((e) => e.schoolId === schoolId));
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);
    return found;
  }

  /**
   * CORE-11.B03 (XM-04, POL-05) — what a school the student left may read:
   * who they were and their enrollments there. Enough for that school's
   * invoices, statements and receipts; no guardian, contact, health or notes.
   */
  private historicalView(student: Student, schoolId: string, enrollments: Enrollment[]): HistoricalStudentDto {
    return {
      historical: true,
      studentId: student.studentId,
      schoolId: student.primarySchoolId,
      historicalSchoolId: schoolId,
      firstName: student.firstName,
      lastName: student.lastName,
      fullName: buildFullName(student),
      ...(student.studentNumber && { studentNumber: student.studentNumber }),
      ...(student.emisStudentId && { emisStudentId: student.emisStudentId }),
      currentGradeLevel: student.currentGradeLevel,
      status: student.status,
      ...(student.enrollmentDate && { enrollmentDate: student.enrollmentDate }),
      enrollmentsAtSchool: enrollments
        .map((e) => ({
          academicYearId: e.academicYearId,
          gradeLevel: e.gradeLevel,
          status: e.status,
          ...(e.entryDate && { entryDate: e.entryDate }),
          ...(e.exitWithdrawDate && { exitWithdrawDate: e.exitWithdrawDate }),
        }))
        .sort((a, b) => a.academicYearId.localeCompare(b.academicYearId)),
    };
  }

  /**
   * List students for a school
   */
  async listStudents(
    schoolId: string,
    context: RequestContext,
    limit: number = 50,
    lastEvaluatedKey?: string,
    filters?: {
      gradeLevel?: string;
      status?: string;
      search?: string;
      sort?: StudentListSort;
      /** Comma-separated section ids: students rostered in any of them. */
      sectionId?: string;
      absentToday?: boolean;
      backToday?: boolean;
      /** #1948 — comma-separated tag ids: students holding any of them today. */
      tagId?: string;
      /** #1948 — a saved group: its students today. */
      groupId?: string;
    },
    options: {
      linkedOnly?: boolean;
      withTotal?: boolean;
      include?: StudentListInclude[];
      academicYearId?: string;
      termId?: string;
      startDate?: string;
      endDate?: string;
    } = {},
  ): Promise<PaginatedResult<StudentListItemDto>> {
    this.logger.debug(
      `listStudents: entry, schoolId=${schoolId}, limit=${limit}, hasSearch=${!!filters?.search}, include=${options.include?.join(',') || 'none'}, scopeFilters=${JSON.stringify({ gradeLevel: filters?.gradeLevel, status: filters?.status })}`,
    );

    const includes = new Set<StudentListInclude>(options.include ?? []);
    if (includes.has('classSection') && !(await academicFlagOn('acadStudentClassSection', context.tenantId))) {
      throw new NotFoundException({ code: 'STUDENT_CLASS_SECTION_DISABLED', message: 'The class section on the student list is not turned on for this tenant', meta: { flag: 'acadStudentClassSection' } });
    }
    if (includes.size > 0) {
      await this.assertEnrichmentPermissions(schoolId, includes, context);
    }

    // Resolve data scope for row-level security (Teacher → section-scoped).
    // `linkedOnly` narrows to the caller's own children or self, whatever
    // their role scope: finance uses it to decide family ownership.
    const scope = options.linkedOnly
      ? await this.dataScopeService.resolveLinkedScope(context.userId, schoolId, context)
      : await this.dataScopeService.resolveScope(context.userId, schoolId, context);

    if (options.linkedOnly && !scope.studentIds?.length) {
      return { items: [], lastEvaluatedKey: undefined, hasMore: false };
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    this.logger.debug(`listStudents: scope type=${scope.type}`);

    // Student scope: directly fetch the specific student records by ID.
    // A school-wide GSI scan with limit=N would return the first N students
    // alphabetically, which are then post-filtered by scope — almost certainly
    // excluding the student's own record when N is small (e.g. limit=1).
    // Fail closed: any non-school scope sees only its own student ids, and an
    // empty one (no linked children, or a failed scope resolve) sees nobody.
    let scopeIds = scope.type === 'school' ? undefined : new Set(scope.studentIds ?? []);
    if (scopeIds && scopeIds.size === 0) {
      return { items: [], lastEvaluatedKey: undefined, hasMore: false };
    }
    const narrowed = await this.narrowByRosterFilters(client, schoolId, filters, context);
    if (narrowed) {
      scopeIds = scopeIds ? new Set([...scopeIds].filter((id) => narrowed.ids.has(id))) : narrowed.ids;
      if (scopeIds.size === 0) {
        return { items: [], lastEvaluatedKey: undefined, hasMore: false, ...(narrowed.partial && { partial: true }) };
      }
    }
    const pageLimit = clampLimit(limit);
    const fullContact = seesFullContact(scope.role, context.role);
    const phoneView: GuardianPhoneView = scope.type !== 'student' && (await academicFlagOn('acadStudentListPhone', context.tenantId))
      ? (fullContact ? 'full' : 'masked')
      : undefined;
    const block = phoneView ? await loadContactBlock(this.dynamoDBClient, context.tenantId) : undefined;
    const toItem = (s: Student) => {
      const item = this.toStudentListItem(s, scope.role, phoneView, block);
      const view = scope.type === 'student' ? forPortalReader(item, s, context.userId, scope.role) : forStaffReader(item as StudentResponseDto, this.staffReader(scope.role, context));
      const readable = readableRecordFields(s, context.userId, context.role, scope);
      return withoutFields(view, RECORD_FIELDS.filter((field) => !readable.has(field)));
    };

    let pageResult: PaginatedResult<StudentListItemDto>;

    if (scope.type === 'student' && scope.studentIds?.length) {
      const linkedTerm = toSearchTerm(filters?.search);
      const linked: Student[] = [];
      for (const sid of scope.studentIds) {
        const s = await this.dynamoDBClient.getItem<Student>(
          client, context.tenantId, EntityKeyBuilder.student(sid),
        );
        if (s && (!narrowed || narrowed.ids.has(sid)) && (!linkedTerm || rosterMatchesSearch(s, linkedTerm, { phones: false }))) linked.push(s);
      }
      if (filters?.sort) linked.sort(compareStudents(filters.sort, await this.schoolGradeOrder(filters.sort, schoolId, context)));
      const q = listFingerprint(schoolId, { scope: 'linked', gradeLevel: filters?.gradeLevel, status: filters?.status, search: filters?.search, sort: filters?.sort, ...rosterFilterKey(filters) });
      const offset = lastEvaluatedKey ? Number(decodeKey(lastEvaluatedKey, { expected: { q }, keys: ['o', 'q'] })!.o) : 0;
      if (!Number.isInteger(offset) || offset < 0) throw new BadRequestException('Invalid cursor');
      const items = linked.slice(offset, offset + pageLimit);
      const next = offset + items.length;
      const hasMore = next < linked.length;
      pageResult = {
        items: items.map(s => withoutRestrictedPhoneFlags(toItem(s), s, context.userId)),
        lastEvaluatedKey: hasMore ? encodeKey({ o: next, q }) : undefined,
        hasMore,
        ...((filters?.sort || options.withTotal) && { total: linked.length }),
      };
    } else {
      // Query by school using GSI1
      const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
      
      // Build filter expression
      let filterExpression = 'entityType = :entityType';
      const expressionValues: Record<string, any> = {
        ':entityType': 'STUDENT',
      };

      if (filters?.gradeLevel) {
        filterExpression += ' AND currentGradeLevel = :gradeLevel';
        expressionValues[':gradeLevel'] = filters.gradeLevel;
      }

      const statuses = splitList(filters?.status);
      if (statuses.length === 1) {
        filterExpression += ' AND #status = :status';
        expressionValues[':status'] = statuses[0];
      } else if (statuses.length > 1) {
        filterExpression += ` AND #status IN (${statuses.map((_, i) => `:status${i}`).join(', ')})`;
        statuses.forEach((v, i) => { expressionValues[`:status${i}`] = v; });
      }

      const searchTerm = toSearchTerm(filters?.search);
      const phones = fullContact;

      if (filters?.sort || options.withTotal) {
        pageResult = await this.listWholeRoster(client, context, schoolId, gsi1pk, filterExpression, expressionValues, {
          cursor: lastEvaluatedKey,
          limit: pageLimit,
          filters: filters ?? {},
          match: (s) => (!scopeIds || scopeIds.has(s.studentId)) && (!searchTerm || rosterMatchesSearch(s, searchTerm, { phones })),
          toItem,
        });
      } else {
        const exclusiveStartKey = decodeKey(lastEvaluatedKey, { expected: { tenantId: context.tenantId, gsi1pk }, keys: gsiKeyNames('GSI1') });

        // A grade or status filter applies after Limit, so it reads through the
        // filling path below too.
        if (!searchTerm && !scopeIds && !filters?.gradeLevel && !filters?.status && !narrowed) {
          const result = await this.dynamoDBClient.queryGSI<Student>(
            client,
            'GSI1',
            gsi1pk,
            'STUDENT#',
            'begins_with',
            filterExpression,
            expressionValues,
            filters?.status ? { '#status': 'status' } : undefined,
            pageLimit,
            true,
            exclusiveStartKey
          );
          pageResult = {
            items: result.items.map(toItem),
            lastEvaluatedKey: result.lastEvaluatedKey,
            hasMore: result.hasMore,
          };
        } else {
          // DynamoDB's Limit applies before the in-memory search and scope checks,
          // so read on until `limit` rows match and resume after the last one.
          const page = await queryMatches<Student>({
            read: async (startKey, pageSize) => {
              const result = await this.dynamoDBClient.queryGSI<Student>(
                client,
                'GSI1',
                gsi1pk,
                'STUDENT#',
                'begins_with',
                filterExpression,
                expressionValues,
                filters?.status ? { '#status': 'status' } : undefined,
                pageSize,
                true,
                startKey,
              );
              return { items: result.items, lastEvaluatedKey: decodeKey(result.lastEvaluatedKey) };
            },
            keyOf: (s) => gsiItemKey('GSI1', s),
            match: (s) =>
              (!scopeIds || scopeIds.has(s.studentId)) &&
              (!searchTerm || rosterMatchesSearch(s, searchTerm, { phones })),
            limit: pageLimit,
            startKey: exclusiveStartKey,
          });

          this.logger.debug(
            `listStudents: filtered path, scope=${scope.type}, hasSearch=${!!searchTerm}, returned=${page.items.length}, hasMore=${page.hasMore}`,
          );

          pageResult = {
            items: page.items.map(toItem),
            lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
            hasMore: page.hasMore,
            partial: page.partial,
          };
        }
      }
    }

    if (narrowed?.partial) pageResult = { ...pageResult, partial: true };

    if (scope.type !== 'student' && pageResult.items.length > 0) {
      pageResult = { ...pageResult, items: await this.withEntrySource(client, schoolId, context, pageResult.items, options.academicYearId) };
    }

    if (includes.size === 0 || pageResult.items.length === 0) {
      return pageResult;
    }

    return this.enrichStudentList(client, schoolId, pageResult, scope, context, {
      includes,
      academicYearId: options.academicYearId,
      termId: options.termId,
      startDate: options.startDate,
      endDate: options.endDate,
    });
  }

  /**
   * The students a roster filter leaves in play, or undefined when none is set:
   * `sectionId` (several, comma-separated), `absentToday` and `backToday` combine
   * as an intersection. An unreadable attendance day makes the page `partial`.
   */
  private async narrowByRosterFilters(
    client: DynamoDBDocumentClient,
    schoolId: string,
    filters: { sectionId?: string; absentToday?: boolean; backToday?: boolean; tagId?: string; groupId?: string } | undefined,
    context: RequestContext,
  ): Promise<{ ids: Set<string>; partial: boolean } | undefined> {
    const sectionIds = splitList(filters?.sectionId);
    const tagIds = splitList(filters?.tagId);
    if (sectionIds.length === 0 && tagIds.length === 0 && !filters?.groupId && !filters?.absentToday && !filters?.backToday) return undefined;
    let ids: Set<string> | undefined;
    let partial = false;
    const intersect = (next: Set<string>) => { ids = ids ? new Set([...ids].filter((id) => next.has(id))) : next; };
    if (sectionIds.length > 0) {
      const rosters = await Promise.all(sectionIds.map((sectionId) =>
        queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
          const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
            client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
            'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
          );
          return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
        }),
      ));
      intersect(new Set(rosters.flat().map((e) => e.studentId).filter((id): id is string => !!id)));
    }
    if (tagIds.length > 0 || filters?.groupId) {
      if (!this.peopleTags || !this.peopleGroups) throw new Error('tag and group filters need PeopleTagsModule');
      if (tagIds.length > 0) intersect(await this.peopleTags.tagStudentIds(schoolId, tagIds, context));
      if (filters?.groupId) intersect(new Set(await this.peopleGroups.resolveGroupStudentIds(schoolId, filters.groupId, context)));
    }
    if (filters?.absentToday || filters?.backToday) {
      const today = await this.attendanceService.studentStatusToday(schoolId, context);
      partial = today.partial;
      if (filters.absentToday) intersect(today.absent);
      if (filters.backToday) intersect(today.back);
    }
    return { ids: ids ?? new Set<string>(), partial };
  }

  /**
   * Enforce sub-resource permissions when `?include=` asks for sections or
   * attendance rates on `GET /academics/students`, so roles with `students:view`
   * but without `scheduling:view` or `attendance:view` (e.g. Nurse) cannot
   * read those enrichments. TenantAdmin bypasses, matching `PermissionGuard`.
   */
  private async assertEnrichmentPermissions(
    schoolId: string,
    includes: ReadonlySet<StudentListInclude>,
    context: RequestContext,
  ): Promise<void> {
    if (context.role === 'TenantAdmin') return;
    const httpContext = {
      tenantId: context.tenantId,
      userId: context.userId,
      jwtToken: context.jwtToken,
      userRole: context.role,
    };
    const checks: Array<{ resource: string; action: string }> = [];
    if (includes.has('sections')) checks.push({ resource: 'scheduling', action: 'view' });
    if (includes.has('attendanceRate')) checks.push({ resource: 'attendance', action: 'view' });

    const results = await Promise.all(
      checks.map(async ({ resource, action }) => ({
        resource,
        action,
        decision: asked(await this.identityClient.checkPermission(context.userId, resource, action, schoolId, httpContext)),
      })),
    );
    const denied = results.find((r) => !r.decision?.allowed);
    if (denied) {
      throw new ForbiddenException(`Permission denied: ${denied.resource}:${denied.action}`);
    }
  }

  /**
   * Attach opt-in `sections` and/or `attendanceRate` enrichments to a page of
   * students using school-wide reads (zero per-student or per-section N+1 reads).
   */
  private async enrichStudentList(
    client: DynamoDBDocumentClient,
    schoolId: string,
    pageResult: PaginatedResult<StudentListItemDto>,
    scope: DataScope,
    context: RequestContext,
    opts: {
      includes: ReadonlySet<StudentListInclude>;
      academicYearId?: string;
      termId?: string;
      startDate?: string;
      endDate?: string;
    },
  ): Promise<PaginatedResult<StudentListItemDto>> {
    const pageStudentIds = pageResult.items.map((s) => s.studentId);
    const pageStudentSet = new Set(pageStudentIds);

    const [sectionsByStudent, attendanceResult, documentsByStudent, classSectionByStudent] = await Promise.all([
      opts.includes.has('sections')
        ? this.loadSectionsByStudent(client, schoolId, pageStudentSet, scope, context, opts.academicYearId)
        : Promise.resolve(undefined),
      opts.includes.has('attendanceRate')
        ? this.attendanceService.getStudentRates(
            schoolId,
            {
              studentIds: pageStudentIds,
              academicYearId: opts.academicYearId,
              termId: opts.termId,
              startDate: opts.startDate,
              endDate: opts.endDate,
              scope,
            },
            context,
          )
        : Promise.resolve(undefined),
      opts.includes.has('documents')
        ? this.loadDocumentTypes(client, schoolId, pageStudentSet, scope, context)
        : Promise.resolve(undefined),
      opts.includes.has('classSection')
        ? this.loadClassSections(client, schoolId, pageStudentSet, scope, context, opts.academicYearId)
        : Promise.resolve(undefined),
    ]);

    const enrichedItems = pageResult.items.map((item) => {
      const next: StudentListItemDto = { ...item };
      if (sectionsByStudent) {
        next.sections = sectionsByStudent.get(item.studentId) ?? [];
      }
      if (documentsByStudent) {
        next.documentTypes = documentsByStudent.get(item.studentId) ?? [];
      }
      const classSection = classSectionByStudent?.get(item.studentId);
      if (classSection) next.classSection = classSection;
      if (attendanceResult) {
        next.attendanceRate = attendanceResult.rates.get(item.studentId) ?? {
          studentId: item.studentId,
          presentDays: 0,
          recordedDays: 0,
          rate: null,
        };
      }
      return next;
    });

    return {
      ...pageResult,
      items: enrichedItems,
      ...(pageResult.partial || attendanceResult?.partial ? { partial: true } : {}),
    };
  }

  /** #1846 — one read of `STUDENT_DOCUMENT#<id>#` per student on the page, ten at a time; empty kinds when documents are off for the tenant. */
  private async loadDocumentTypes(
    client: DynamoDBDocumentClient,
    schoolId: string,
    pageStudentIds: ReadonlySet<string>,
    scope: DataScope,
    context: RequestContext,
  ): Promise<Map<string, StudentDocumentType[]>> {
    if (!(await academicFlagOn('acadStudentDocuments', context.tenantId))) return documentTypesByStudent([], schoolId, pageStudentIds, undefined);
    const ids = [...pageStudentIds];
    const rows: DocumentPresenceRow[] = [];
    for (let i = 0; i < ids.length; i += 10) {
      const batches = await Promise.all(ids.slice(i, i + 10).map((studentId) =>
        queryEveryPage<DocumentPresenceRow>(async (startKey, limit) => {
          const page = await this.dynamoDBClient.query<DocumentPresenceRow>(
            client, context.tenantId, EntityKeyBuilder.studentDocumentPrefix(studentId), 'schoolId = :school', { ':school': schoolId }, undefined, limit, startKey,
          );
          return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
        })));
      for (const b of batches) rows.push(...b);
    }
    const role = context.role === 'TenantAdmin' ? 'TenantAdmin' : scope.role;
    return documentTypesByStudent(rows, schoolId, pageStudentIds, role);
  }

  /** The school's live classrooms (of the year, when named) and live roster rows, cached per tenant, school and year for 60s. */
  private async schoolSectionRows(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
    academicYearId?: string,
  ): Promise<{ sections: CourseSection[]; enrollments: SectionEnrollment[] }> {
    const cacheKey = `${context.tenantId}:${schoolId}:${academicYearId ?? '*'}`;
    const now = Date.now();
    const cached = this.schoolSectionsCache.get(cacheKey);
    let sections: CourseSection[];
    let enrollments: SectionEnrollment[];

    if (cached && now - cached.cachedAt < SCHOOL_SECTIONS_CACHE_TTL_MS) {
      // Refresh LRU position
      this.schoolSectionsCache.delete(cacheKey);
      this.schoolSectionsCache.set(cacheKey, cached);
      sections = cached.sections;
      enrollments = cached.enrollments;
    } else {
      const schoolPk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
      [sections, enrollments] = await Promise.all([
        queryEveryPage<CourseSection>(async (startKey, limit) => {
          const page = await this.dynamoDBClient.queryGSI<CourseSection>(
            client,
            'GSI1',
            schoolPk,
            'SECTION#',
            'begins_with',
            `entityType = :type AND isActive = :live${academicYearId ? ' AND academicYearId = :year' : ''}`,
            { ':type': 'SECTION', ':live': true, ...(academicYearId && { ':year': academicYearId }) },
            undefined,
            limit,
            true,
            startKey,
          );
          return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
        }),
        queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
          const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
            client,
            'GSI1',
            schoolPk,
            'SEC_ENROLL#',
            'begins_with',
            'isActive = :live',
            { ':live': true },
            undefined,
            limit,
            true,
            startKey,
          );
          return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
        }),
      ]);
      if (this.schoolSectionsCache.size >= SCHOOL_SECTIONS_CACHE_MAX_SIZE) {
        const oldest = this.schoolSectionsCache.keys().next().value;
        if (oldest !== undefined) this.schoolSectionsCache.delete(oldest);
      }
      this.schoolSectionsCache.set(cacheKey, { sections, enrollments, cachedAt: now });
    }
    return { sections, enrollments };
  }

  /**
   * #1612 — each student's class section letter for the year (`classSectionOf`),
   * from the same cached school-wide reads as `include=sections`, limited to
   * the caller's classrooms for a section-scoped role. The year is the named
   * one, else the school's current year; without either nothing is attached.
   */
  private async loadClassSections(
    client: DynamoDBDocumentClient,
    schoolId: string,
    pageStudentIds: ReadonlySet<string>,
    scope: DataScope,
    context: RequestContext,
    academicYearId?: string,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const yearId = academicYearId || (await this.currentYearId(schoolId, context));
    if (!yearId) return out;
    const { sections, enrollments } = await this.schoolSectionRows(client, schoolId, context, yearId);
    const byId = new Map(sections
      .filter((s) => s.academicYearId === yearId && (scope.type !== 'section' || this.dataScopeService.isSectionInScope(scope, s.sectionId)))
      .map((s) => [s.sectionId, s]));
    const byStudent = new Map<string, CourseSection[]>();
    for (const e of enrollments) {
      if (!pageStudentIds.has(e.studentId)) continue;
      const sec = byId.get(e.sectionId);
      if (!sec) continue;
      const list = byStudent.get(e.studentId) ?? [];
      list.push(sec);
      byStudent.set(e.studentId, list);
    }
    for (const [studentId, list] of byStudent) {
      const label = classSectionOf(list);
      if (label) out.set(studentId, label);
    }
    return out;
  }

  private async currentYearId(schoolId: string, context: RequestContext): Promise<string | undefined> {
    try {
      const years = await this.identityClient.getAcademicYears(schoolId, {
        tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role, userName: context.username,
      });
      return years?.find((y) => y.isCurrent)?.yearId;
    } catch (err) {
      this.logger.warn(`current year unavailable, class sections left out: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Two school-wide GSI1 reads (`SECTION#` + `SEC_ENROLL#`) grouped by student.
   * Raw school-wide rows are cached per `(tenantId, schoolId, academicYearId)`
   * for 60s (bounded LRU, max 50 entries) so paginated student list calls avoid
   * repeating full-school scans. `DataScopeService.isSectionInScope` is always
   * applied AFTER cache lookup so caller isolation is preserved.
   */
  private async loadSectionsByStudent(
    client: DynamoDBDocumentClient,
    schoolId: string,
    pageStudentIds: ReadonlySet<string>,
    scope: DataScope,
    context: RequestContext,
    academicYearId?: string,
  ): Promise<Map<string, StudentListSectionDto[]>> {
    const { sections, enrollments } = await this.schoolSectionRows(client, schoolId, context, academicYearId);

    const sectionDtoById = new Map<string, StudentListSectionDto>();
    for (const s of sections) {
      if (scope.type === 'section' && !this.dataScopeService.isSectionInScope(scope, s.sectionId)) {
        continue;
      }
      const sectionName =
        s.sectionName ||
        `${s.courseName || s.courseCode || ''} ${s.sectionNumber ?? ''}`.trim() ||
        s.sectionNumber;
      sectionDtoById.set(s.sectionId, {
        sectionId: s.sectionId,
        sectionName,
        sectionNumber: s.sectionNumber,
        ...(s.courseId ? { courseId: s.courseId } : {}),
      });
    }

    const byStudent = new Map<string, Map<string, StudentListSectionDto>>();
    for (const e of enrollments) {
      if (!pageStudentIds.has(e.studentId)) continue;
      const sec = sectionDtoById.get(e.sectionId);
      if (!sec) continue;
      let studentSections = byStudent.get(e.studentId);
      if (!studentSections) {
        studentSections = new Map();
        byStudent.set(e.studentId, studentSections);
      }
      studentSections.set(sec.sectionId, sec);
    }

    const result = new Map<string, StudentListSectionDto[]>();
    for (const [studentId, secMap] of byStudent) {
      const sorted = [...secMap.values()].sort(
        (a, b) =>
          a.sectionName.localeCompare(b.sectionName) ||
          a.sectionNumber.localeCompare(b.sectionNumber) ||
          a.sectionId.localeCompare(b.sectionId),
      );
      result.set(studentId, sorted);
    }
    return result;
  }

  /**
   * The school's own grade codes in its order, for `sort=grade`. Without
   * them (identity unavailable, or a school that lists none) the sort falls
   * back to the platform grade order.
   */
  private async schoolGradeOrder(sort: StudentListSort, schoolId: string, context: RequestContext): Promise<string[]> {
    if (sort !== 'grade') return [];
    try {
      const school = await this.identityClient.getSchool(schoolId, {
        tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role, userName: context.username,
      });
      return school.enabledGradeLevels ?? [];
    } catch (err) {
      this.logger.warn(`schoolGradeOrder: school grades unavailable, platform grade order used: ${(err as Error).message}`);
      return [];
    }
  }

  /**
   * ACAD-5.B01 — the filtered, scoped roster read to the end, ordered when a
   * sort is asked for (index order otherwise), then paged by offset. The
   * cursor names the query it belongs to, so it cannot resume another one.
   */
  private async listWholeRoster(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    gsi1pk: string,
    filterExpression: string,
    expressionValues: Record<string, unknown>,
    opts: {
      cursor?: string;
      limit: number;
      filters: { gradeLevel?: string; status?: string; search?: string; sort?: StudentListSort; sectionId?: string; absentToday?: boolean; backToday?: boolean };
      match: (s: Student) => boolean;
      toItem: (s: Student) => StudentListItemDto;
    },
  ): Promise<PaginatedResult<StudentListItemDto>> {
    const { gradeLevel, status, search, sort } = opts.filters;
    const q = listFingerprint(schoolId, { gradeLevel, status, search, sort, ...rosterFilterKey(opts.filters) });
    const offset = opts.cursor ? Number(decodeKey(opts.cursor, { expected: { q }, keys: ['o', 'q'] })!.o) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new BadRequestException('Invalid cursor');

    const matched: Student[] = [];
    let startKey: Record<string, unknown> | undefined;
    let pages = 0;
    do {
      if (++pages > GRADE_COUNT_MAX_PAGES) {
        throw new ServiceUnavailableException(`listStudents: school ${schoolId} still unfinished after ${GRADE_COUNT_MAX_PAGES} pages`);
      }
      const result = await this.dynamoDBClient.queryGSI<Student>(
        client, 'GSI1', gsi1pk, 'STUDENT#', 'begins_with', filterExpression, expressionValues,
        status ? { '#status': 'status' } : undefined, 1000, true, startKey,
      );
      matched.push(...result.items.filter(opts.match));
      startKey = decodeKey(result.lastEvaluatedKey);
    } while (startKey);
    if (sort) matched.sort(compareStudents(sort, await this.schoolGradeOrder(sort, schoolId, context)));

    const items = matched.slice(offset, offset + opts.limit);
    const next = offset + items.length;
    const hasMore = next < matched.length;
    return {
      items: items.map(opts.toItem),
      lastEvaluatedKey: hasMore ? encodeKey({ o: next, q }) : undefined,
      hasMore,
      total: matched.length,
    };
  }

  /**
   * How many students with `status` each grade (`currentGradeLevel`) holds
   * at a school, under the same data scope as `listStudents`. Lets a client
   * size a whole-grade batch without loading the roster. A student with no
   * grade is not counted.
   *
   * Reads the school's students to the end; a roster past the page cap
   * throws rather than reporting short counts.
   */
  async countStudentsByGrade(
    schoolId: string,
    status: string,
    context: RequestContext,
  ): Promise<Array<{ gradeLevel: string; count: number }>> {
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const counts = new Map<string, number>();
    const tally = (students: Student[]) => {
      for (const s of students) {
        if (s.currentGradeLevel) counts.set(s.currentGradeLevel, (counts.get(s.currentGradeLevel) ?? 0) + 1);
      }
    };
    const sorted = () =>
      [...counts]
        .map(([gradeLevel, count]) => ({ gradeLevel, count }))
        .sort((a, b) => a.gradeLevel.localeCompare(b.gradeLevel, undefined, { numeric: true }));

    if (scope.type === 'student' && scope.studentIds?.length) {
      for (const sid of scope.studentIds) {
        const s = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(sid));
        if (s && s.status === status) tally([s]);
      }
      return sorted();
    }

    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    let startKey: Record<string, unknown> | undefined;
    for (let page = 0; page < GRADE_COUNT_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<Student>(
        client,
        'GSI1',
        gsi1pk,
        'STUDENT#',
        'begins_with',
        'entityType = :entityType AND #status = :status',
        { ':entityType': 'STUDENT', ':status': status },
        { '#status': 'status' },
        1000,
        true,
        startKey,
      );
      tally(this.dataScopeService.filterByStudentScope(scope, result.items));
      if (!result.lastEvaluatedKey) return sorted();
      startKey = JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString());
    }
    throw new Error(
      `countStudentsByGrade: school ${schoolId} still unfinished after ${GRADE_COUNT_MAX_PAGES} pages`,
    );
  }

  /**
   * Update student
   */
  async updateStudent(
    studentId: string,
    updateStudentDto: UpdateStudentDto,
    context: RequestContext
  ): Promise<StudentResponseDto> {
    this.logger.debug(`updateStudent: entry, studentId=${studentId}, updatedFields=${Object.keys(updateStudentDto).filter(k => (updateStudentDto as any)[k] !== undefined).join(',')}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const { expectedVersion } = updateStudentDto;
    const student = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
      expectedVersion !== undefined
    );

    if (!student) {
      throw new NotFoundException('Student not found');
    }
    // A page that says which version it read never writes over a later one.
    if (expectedVersion !== undefined && expectedVersion !== (student.version ?? 0)) {
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
    }

    // #480 — the IEMIS student ID became patchable in this change. It carries
    // two invariants that previously existed only on the create path, and a
    // third that is new.
    //
    // Write-once. CEHRD issues the ID after Flash I, so `null -> value` is the
    // normal lifecycle and must work. Re-pointing a pupil at a *different*
    // federal record, or clearing one, is refused for the same reason
    // `emisSchoolCode` is immutable (field-governance.ts): it detaches the
    // student from their government record. Re-sending the same value stays
    // idempotent. The one exception is a TenantAdmin correcting a mistyped ID
    // to another non-empty one, with a reason, written together with an
    // academic audit row that records both IDs.
    const patchedEmisId = updateStudentDto.emisStudentId;
    let emisCorrection: { previousEmisId: string; newEmisId: string; reason: string } | undefined;
    if (patchedEmisId !== undefined && patchedEmisId !== student.emisStudentId) {
      if (student.emisStudentId) {
        if (context.role !== 'TenantAdmin' || !patchedEmisId) {
          throw new ConflictException({
            message:
              `emisStudentId is write-once and is already set on this student; only a TenantAdmin can correct it to another ID. ` +
              `Existing=${student.emisStudentId}, requested=${patchedEmisId || '(cleared)'}.`,
            errorCode: 'EMIS_STUDENT_ID_IMMUTABLE',
            details: { field: 'emisStudentId', studentId },
          });
        }
        if (!updateStudentDto.emisStudentIdCorrectionReason) {
          throw new BadRequestException({
            message: 'Correcting an emisStudentId that is already set needs emisStudentIdCorrectionReason',
            errorCode: 'EMIS_CORRECTION_REASON_REQUIRED',
            details: { field: 'emisStudentIdCorrectionReason', studentId },
          });
        }
        emisCorrection = { previousEmisId: student.emisStudentId, newEmisId: patchedEmisId, reason: updateStudentDto.emisStudentIdCorrectionReason };
      }

      // Tenant uniqueness — the same check `createStudent` runs, via the same
      // GSI7 lookup. Without it the update path could mint a duplicate that
      // create would have rejected, and CEHRD treats one ID as one pupil.
      if (patchedEmisId) {
        const existing = await this.findByEmisStudentId(
          context.tenantId,
          patchedEmisId,
          context.jwtToken,
        );
        if (existing && existing.studentId !== studentId) {
          throw new ConflictException(
            `Student with emisStudentId=${patchedEmisId} already exists (studentId=${existing.studentId})`,
          );
        }
      }
    }

    // Convert DTO to entity fields using mapper
    const entityUpdates = updateStudentDtoToEntity(updateStudentDto);
    await this.keepUnseenContacts(entityUpdates, student, context);
    // A field the writer cannot see is not theirs to change, whatever the page sends back.
    const hidden = await this.withheldFromWriter(student, context);
    const notSaved = notSavedNames(entityUpdates, hidden);
    for (const field of hidden) delete (entityUpdates as Record<string, unknown>)[field];
    if (entityUpdates.medicalInfo) {
      const sent = Object.fromEntries(Object.entries(entityUpdates.medicalInfo).filter(([, v]) => v !== undefined));
      entityUpdates.medicalInfo = { ...student.medicalInfo, ...sent };
    }
    if (entityUpdates.medicalInfo && healthChanged(student.medicalInfo, entityUpdates.medicalInfo)) {
      Object.assign(entityUpdates, await this.healthStamp(context));
    }
    
    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};
    // CORE-5.B03 — linked portal users of the guardians this update drops.
    const unlinkedUserIds = new Set<string>();
    // CORE-5.B07 — guardians this update adds.
    const addedGuardians: Guardian[] = [];
    // #1625 — the Contact rows written with the guardians.
    let contactPlan: GuardianPlan | undefined;

    // Apply mapped entity updates
    for (const [key, value] of Object.entries(entityUpdates)) {
      if (value !== undefined) {
        if (key === 'status') {
          updates.push('#status = :status');
          values[':status'] = value;
          names['#status'] = 'status';
          
          if (value === 'withdrawn' || value === 'transferred') {
            updates.push('withdrawalDate = :withdrawalDate');
            values[':withdrawalDate'] = await this.schoolToday(context);
          }
        } else if (key === 'guardians' && Array.isArray(value)) {
          // #503 — this SETs the whole array, so anything the client cannot
          // send is destroyed on every write. `userId` is not on guardianSchema
          // at all (Zod strips it, the mapper whitelists it out) and
          // `hasPortalAccess` defaults to false there, so an omitted flag is
          // indistinguishable from an explicit one. Both are server-owned —
          // only linkGuardianToUser writes them — so carry them forward from
          // the stored row for every guardian the payload still names. A
          // guardian absent from the payload is still dropped.
          const storedGuardians = new Map<string, Guardian>(
            (student.guardians ?? []).map(g => [g.guardianId, g]),
          );
          const keptIds = new Set(value.map((g: any) => g.guardianId).filter(Boolean));
          const keptUserIds = new Set((student.guardians ?? []).filter(g => keptIds.has(g.guardianId) && g.userId).map(g => g.userId as string));
          for (const g of student.guardians ?? []) {
            if (g.userId && !keptIds.has(g.guardianId) && !keptUserIds.has(g.userId)) unlinkedUserIds.add(g.userId);
          }
          updates.push('guardians = :guardians');
          const newIds = new Set<string>();
          // A marked person sent back under no id, or another one, is still that person.
          const droppedMarked = (student.guardians ?? []).filter(g => g.contactRestricted && !keptIds.has(g.guardianId));
          const mergedGuardians = withPrimaryGuardian(value.map((g: any, i: number) => {
            const stored = g.guardianId ? storedGuardians.get(g.guardianId) : undefined;
            // CORE-5.B07 — a guardian added with portal access requested stores
            // the request; a stored guardian keeps its own.
            const portalIntent = stored ? stored.portalIntent : g.hasPortalAccess === true || undefined;
            const merged: Guardian = {
              ...g,
              guardianId: g.guardianId || uuid(),
              hasPortalAccess: stored?.hasPortalAccess ?? false,
              ...(stored?.userId ? { userId: stored.userId } : {}),
              ...(stored?.contactUniqueId ? { contactUniqueId: stored.contactUniqueId } : {}),
              ...(stored?.contactId ? { contactId: stored.contactId } : g.contactId && !stored ? { contactId: g.contactId } : {}),
            };
            if (portalIntent) merged.portalIntent = true;
            else delete merged.portalIntent;
            // "No contact" is cleared only by sending `false`; a save that does not mention it keeps it.
            if (updateStudentDto.guardians?.[i]?.contactRestricted === undefined
              && (stored ? stored.contactRestricted : droppedMarked.some((m) => sameGuardian(m, merged)))) {
              merged.contactRestricted = true;
            }
            if (!stored) newIds.add(merged.guardianId);
            return merged;
          }));
          await this.refuseSignedInEmailChange(client, context, student, storedGuardians, mergedGuardians);
          const storedEmails = new Set((student.guardians ?? []).map((g) => g.email?.trim().toLowerCase()));
          await refuseStudentLoginEmails(
            this.identityClient, student.primarySchoolId,
            mergedGuardians.map((g) => g.email).filter((e) => !storedEmails.has(e?.trim().toLowerCase())), context,
          );
          const plan = await this.contactPlan(client, context, student, student.guardians ?? [], mergedGuardians);
          const stamped = plan?.guardians ?? mergedGuardians;
          if (plan) contactPlan = plan;
          values[':guardians'] = stamped;
          addedGuardians.push(...stamped.filter((g) => newIds.has(g.guardianId)));
        } else {
          updates.push(`${key} = :${key}`);
          values[`:${key}`] = value;
        }
      }
    }

    if (updates.length === 0) {
      return { ...(await this.toStudentResponse(student, context)), ...notSaved };
    }

    // Add audit fields
    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';

    // #480 — GSI7 is a sparse index whose keys are derived attributes, written
    // explicitly. The entity factory does this at create; without the same
    // write here a student remediated through this path would carry the ID but
    // be invisible to `findByEmisStudentId`, and so to IEMIS import dedup and
    // to the uniqueness check above. This runs on `null -> value` and on a
    // TenantAdmin correction, which moves the keys to the new ID.
    if (entityUpdates.emisStudentId) {
      updates.push('gsi7pk = :gsi7pk', 'gsi7sk = :gsi7sk');
      values[':gsi7pk'] = GSIKeyBuilder.emisStudent(context.tenantId, entityUpdates.emisStudentId);
      values[':gsi7sk'] = `STUDENT#${studentId}`;
    }

    // Update GSI keys if name changed
    if (entityUpdates.firstName || entityUpdates.lastName) {
      const newFirstName = entityUpdates.firstName || student.firstName;
      const newLastName = entityUpdates.lastName || student.lastName;
      updates.push('gsi1sk = :gsi1sk');
      values[':gsi1sk'] = GSIKeyBuilder.entitySort('STUDENT', `${newLastName.toUpperCase()}#${newFirstName.toUpperCase()}`);
    }

    const queued = addedGuardians.length
      ? await this.guardianProvisioning(studentId, student.primarySchoolId, addedGuardians, context)
      : undefined;
    const outboxItems = [...(queued ?? []), ...this.unlinkedItems(context.tenantId, student.primarySchoolId, studentId, unlinkedUserIds)];
    // CORE-13.B02 (DATA-08) — with `versionCheck` on, the write needs the version read above.
    // The guardians list is written whole, so it lands only on the record it was built from, whatever the caller sends.
    const guard = expectedVersion !== undefined || updates.includes('guardians = :guardians')
      ? versionGuard(student)
      : await versionGuardIfOn('academics', student);
    Object.assign(values, guard?.values);
    let studentCondition = withGuard('attribute_exists(entityKey)', guard);
    if (emisCorrection) {
      studentCondition = `(${studentCondition}) AND emisStudentId = :previousEmisId`;
      values[':previousEmisId'] = emisCorrection.previousEmisId;
    }
    let updatedStudent: Student;
    const contactItems = contactPlan?.items ?? [];
    if (!emisCorrection && unlinkedUserIds.size === 0 && !queued?.length && !contactItems.length) {
      updatedStudent = await this.dynamoDBClient.updateItem<Student>(
        client,
        context.tenantId,
        EntityKeyBuilder.student(studentId),
        `SET ${updates.join(', ')}`,
        values,
        withGuard(undefined, guard),
        names
      ).catch((err: unknown) => versionConflictOr(err, guard));
    } else {
      // CORE-5.B03 — removing a linked guardian removes its link row, and
      // CORE-5.B07 — adding one to provision queues its outbox item, in the
      // same transaction as the student update.
      const table = this.dynamoDBClient.getTableName();
      const items = [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
            UpdateExpression: `SET ${updates.join(', ')}`,
            ExpressionAttributeValues: values,
            ...(Object.keys(names).length > 0 && { ExpressionAttributeNames: names }),
            ConditionExpression: studentCondition,
          },
        },
        ...[...unlinkedUserIds].map((userId) => ({
          Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.guardianLink(userId, studentId) } },
        })),
        ...outboxItems.map((item) => this.outbox.transactPut(item)),
        ...contactItems,
      ];
      const events: AcademicAuditEvent[] = [
        ...(emisCorrection ? [{
          schoolId: student.primarySchoolId,
          action: 'STUDENT_EMIS_ID_CORRECTED',
          target: { type: 'Student', id: studentId },
          before: { emisStudentId: emisCorrection.previousEmisId },
          after: { emisStudentId: emisCorrection.newEmisId },
          reason: emisCorrection.reason,
        }] : []),
        ...(contactPlan && contactItems.length ? [contactsEvent(student, contactPlan.guardians, contactPlan.fields)] : []),
      ];
      assertTransactionFits(items.length + events.length, studentId);
      const write = events.length
        ? this.academicAudit().commit(client, context, items, events)
        : this.dynamoDBClient.transactWrite(client, items);
      await write.catch((err: unknown) => {
        if ((emisCorrection || contactItems.length) && !guard && (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
          throw new ConflictException({ code: 'STUDENT_CHANGED', message: 'The student record changed meanwhile; read it again and retry', meta: { studentId } });
        }
        const studentRefused = (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed';
        if (contactItems.length && !studentRefused && (err as { name?: string }).name === 'TransactionCanceledException') {
          throw new ConflictException({ code: 'STUDENT_CHANGED', message: 'A linked guardian record changed meanwhile; read it again and retry', meta: { studentId } });
        }
        return versionConflictOr(err, guard, 0);
      });
      if (emisCorrection) this.logger.log({ action: 'student.emis_id.corrected', studentId, schoolId: student.primarySchoolId, actorUserId: context.userId });
      await Promise.all(outboxItems.map((item) => this.outbox.dispatch(item)));
      updatedStudent = (await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true))!;
      if (unlinkedUserIds.size) this.logger.log(`Guardian links removed: student=${studentId} count=${unlinkedUserIds.size}`);
      if (queued?.length) this.logger.log(`Guardian portal provisioning queued: student=${studentId} count=${queued.length}`);
      for (const userId of unlinkedUserIds) this.dataScopeService.invalidateScope(userId, student.primarySchoolId);
    }

    this.logger.log(`Student updated: ${studentId}`);

    // Publish student updated event (non-blocking)
    const updatedFields = Object.keys(updateStudentDto).filter(k => k !== 'expectedVersion' && (updateStudentDto as any)[k] !== undefined);
    this.eventsService.publishStudentUpdated(
      context.tenantId,
      studentId,
      student.primarySchoolId,
      updatedFields
    ).catch(err => this.logger.error('Failed to publish StudentUpdated event', err));

    return { ...(await this.toStudentResponse(updatedStudent, context)), ...notSaved };
  }

  /**
   * Update ONLY the Ed-Fi descriptor subset of a student (Sprint 3 S3.7).
   *
   * Why a dedicated endpoint rather than reusing `updateStudent`? Audit
   * boundary: a descriptor edit is compliance-relevant under Nepal IEMIS
   * (demographic categories feed Flash I) and must emit a
   * `student.descriptor.edited` IemisAuditEvent per S3.7. Routing descriptor
   * edits through this narrower method:
   *   - Gives the audit logger a clean before/after diff (URIs only, no PII).
   *   - Prevents general Student PATCHes from accidentally triggering an
   *     audit event every time a guardian's phone number changes.
   *   - Matches the "narrow + explicit" recommendation accepted on
   *     2026-04-23.
   *
   * The audit emit is fail-open — a failure to persist the audit row does
   * NOT revert the student update. The CloudWatch metric filter picks up
   * `iemis.audit.emit_failure` and pages (once SNS is wired pre-Saraswati).
   */
  async updateStudentDescriptors(
    studentId: string,
    patch: StudentDescriptorPatchDto,
    context: RequestContext,
    expectedVersion?: number,
  ): Promise<StudentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const student = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
      expectedVersion !== undefined,
    );
    if (!student) {
      throw new NotFoundException('Student not found');
    }
    if (expectedVersion !== undefined && expectedVersion !== (student.version ?? 0)) {
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
    }

    const descriptorKeys: Array<keyof StudentDescriptorPatchDto> = [
      'sexDescriptor',
      'languageDescriptor',
      'motherTongueDescriptor',
      'disabilities',
      'ethnicityDescriptor',
      'isTransferred',
      'belowPovertyLine',
      'scholarshipCategory',
    ];

    // Build diff for the audit event BEFORE writing — URIs / booleans only,
    // never copy personally-identifying data into audit metadata.
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const changedFields: string[] = [];
    const hidden = await this.withheldFromWriter(student, context);
    const notSaved = notSavedNames(patch, hidden);
    patch = withoutFields(patch, hidden);
    for (const key of descriptorKeys) {
      if (!(key in patch) || patch[key] === undefined) continue;
      const beforeVal = (student as any)[key];
      const afterVal = patch[key];
      if (JSON.stringify(beforeVal) !== JSON.stringify(afterVal)) {
        before[key] = sanitizeForAudit(beforeVal);
        after[key] = sanitizeForAudit(afterVal);
        changedFields.push(key);
      }
    }

    if (changedFields.length === 0) {
      return { ...(await this.toStudentResponse(student, context)), ...notSaved };
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};
    for (const key of changedFields) {
      // Reserved words or fields that need escaping can be added as needed;
      // all current Sprint 3 descriptor fields are safe plain attributes.
      updates.push(`${key} = :${key}`);
      values[`:${key}`] = (patch as any)[key];
    }
    if (changedFields.includes('disabilities') && healthChanged(student.disabilities, patch.disabilities)) {
      for (const [key, value] of Object.entries(await this.healthStamp(context))) {
        updates.push(`${key} = :${key}`);
        values[`:${key}`] = value;
      }
    }
    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';
    const guard = expectedVersion !== undefined ? versionGuard(student) : await versionGuardIfOn('academics', student);
    Object.assign(values, guard?.values);

    const updatedStudent = await this.dynamoDBClient.updateItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
      `SET ${updates.join(', ')}`,
      values,
      withGuard(undefined, guard),
      names,
    ).catch((err: unknown) => versionConflictOr(err, guard));

    this.logger.log(`Student descriptors updated: ${studentId} fields=${changedFields.join(',')}`);

    // Fail-open audit emit. Payload carries URIs + change metadata only —
    // no student name, DOB, guardian contact info, or free-form notes.
    const auditPayload: IemisAuditEventPayload = {
      tenantId: context.tenantId,
      eventType: 'student.descriptor.edited',
      actorUserId: context.userId,
      schoolId: student.primarySchoolId,
      metadata: {
        studentId,
        changedFields,
        before,
        after,
      },
    };
    this.iemisAuditLogger
      .emit(auditPayload, context.jwtToken)
      .catch((err) =>
        this.logger.error(`iemis.audit.emit_failure type=student.descriptor.edited tenant=${context.tenantId} error=${err?.message ?? err}`),
      );

    return { ...(await this.toStudentResponse(updatedStudent, context)), ...notSaved };
  }

  /** The stamp for a change to the health details; the name is left out when the caller has no staff record. */
  private async healthStamp(context: RequestContext) {
    let name: string | undefined;
    try {
      const { staffId } = await this.identityClient.getOwnStaffId(context.userId, context);
      const staff = staffId ? await this.identityClient.getStaffIfExists(staffId, context) : null;
      if (staff) name = `${staff.firstName} ${staff.lastSurname}`.trim();
    } catch (error) {
      this.logger.warn(`health details editor name unavailable: ${(error as Error)?.message}`);
    }
    return {
      healthDetailsUpdatedAt: new Date().toISOString(),
      healthDetailsUpdatedBy: context.userId,
      // Cleared when unknown, so an earlier editor's name never stays beside a later change.
      healthDetailsUpdatedByName: name ?? '',
    };
  }

  /**
   * Delete student (soft delete)
   */
  async deleteStudent(
    studentId: string,
    context: RequestContext
  ): Promise<void> {
    this.logger.debug(`deleteStudent: entry, studentId=${studentId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const student = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId)
    );

    if (!student) {
      throw new NotFoundException('Student not found');
    }

    await this.endOpenEnrollments(studentId, context);

    if (await this.hasActiveSectionEnrollment(client, context.tenantId, studentId)) {
      throw new BadRequestException(
        'Cannot deactivate student with active section enrollments. Drop all enrollments first.',
      );
    }

    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
      'SET #status = :status, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
      {
        ':zero': 0,
        ':inc': 1,
        ':status': 'inactive',
        ':updatedAt': new Date().toISOString(),
        ':updatedBy': context.userId,
      },
      undefined,
      { '#status': 'status', '#version': 'version' }
    );

    this.logger.log(`Student deleted (soft): ${studentId}`);
  }

  /**
   * Removing a student ends every open year enrollment (and the section
   * associations under it) through the normal withdrawal path. Invoices are
   * never touched here: voiding money stays a separate finance action.
   */
  private async endOpenEnrollments(studentId: string, context: RequestContext): Promise<void> {
    const history = await this.enrollmentService.getStudentEnrollmentHistory(studentId, context);
    const open = history.filter((e) => !TERMINAL_ENROLLMENT_STATUSES.has(e.status));
    if (open.length === 0) return;

    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null) ?? null;
    const today = localIsoDate(timeZone);
    for (const enrollment of open) {
      const entry = enrollment.entryDate ?? enrollment.enrollmentDate;
      await this.enrollmentService.withdrawStudent(
        enrollment.schoolId,
        enrollment.academicYearId,
        studentId,
        {
          withdrawalDate: entry && entry > today ? entry : today,
          reason: 'Removed by an administrator',
          exitWithdrawTypeDescriptor: 'Other',
        },
        context,
      );
    }
  }

  /**
   * Get student profile with aggregated data
   */
  async getStudentProfile(
    studentId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<StudentProfileDto> {
    this.logger.debug(`getStudentProfile: entry, studentId=${studentId}, schoolId=${schoolId || 'not provided'}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Get student entity directly
    const studentEntity = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId)
    );

    if (!studentEntity) {
      throw new NotFoundException('Student not found');
    }

    // Row-level security: verify student is in user's data scope
    let portalReader = false;
    let scopeRole: string | undefined;
    const resolvedSchoolId = schoolId || studentEntity.primarySchoolId;
    if (!resolvedSchoolId && context.role !== 'TenantAdmin') {
      throw new NotFoundException('Student not found');
    }
    let readerScope: DataScope | undefined;
    if (resolvedSchoolId) {
      const scope = await this.dataScopeService.resolveScope(context.userId, resolvedSchoolId, context);
      scopeRole = scope.role;
      if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
        throw new NotFoundException('Student not found');
      }
      readerScope = scope;
      portalReader = scope.type === 'student';
    }
    // POL-05: a school the student has left reads only the historical view
    // (GET /academics/students/:id), never the current profile.
    if (context.role !== 'TenantAdmin' && schoolId && studentEntity.primarySchoolId && studentEntity.primarySchoolId !== schoolId) {
      throw new NotFoundException({ code: 'STUDENT_LEFT_SCHOOL', message: 'The student no longer attends this school; read their record instead' });
    }
    
    // Get enrollment history
    const enrollments = await this.enrollmentService.getStudentEnrollmentHistory(studentId, context);

    // Find current/most recent enrollment (enrolled is the active status)
    const currentEnrollmentDto = enrollments.find(e => e.status === 'enrolled' || e.status === 'active') || enrollments[0];

    // The generic enrollment mapper leaves academicYearName undefined. Resolve
    // it here (where the school data is reachable) so the FE profile shows the
    // year instead of "—". Best-effort — a failed lookup leaves the optional
    // field undefined rather than 500ing the whole profile.
    let resolvedAcademicYearName: string | undefined = currentEnrollmentDto?.academicYearName;
    if (currentEnrollmentDto && !resolvedAcademicYearName && resolvedSchoolId) {
      try {
        const years = await this.identityClient.getAcademicYears(resolvedSchoolId, context);
        resolvedAcademicYearName = years.find(y => y.yearId === currentEnrollmentDto.academicYearId)?.name;
      } catch (error) {
        this.logger.debug(`getStudentProfile: academic-year name lookup failed for student ${studentId}`);
      }
    }

    // Build current enrollment object for profile
    const currentEnrollment = currentEnrollmentDto ? {
      enrollmentId: currentEnrollmentDto.enrollmentId,
      academicYearId: currentEnrollmentDto.academicYearId,
      academicYearName: resolvedAcademicYearName,
      gradeLevel: currentEnrollmentDto.gradeLevel,
      enrollmentDate: currentEnrollmentDto.enrollmentDate,
      status: currentEnrollmentDto.status,
    } : undefined;

    // Build enrollment history for profile
    const enrollmentHistory = enrollments.map(e => ({
      enrollmentId: e.enrollmentId,
      academicYearId: e.academicYearId,
      academicYearName: e.academicYearName,
      gradeLevel: e.gradeLevel,
      schoolId: e.schoolId,
      schoolName: e.schoolName,
      enrollmentDate: e.enrollmentDate,
      withdrawalDate: e.withdrawalDate,
      status: e.status,
    }));
    
    // Get attendance summary for current enrollment
    let attendanceSummary: { totalDays: number; present: number; absent: number; late: number; excused: number; attendanceRate: number | null } | undefined;
    if (currentEnrollmentDto) {
      try {
        // Calculate date range for current year (use enrollment date to now)
        const startDate = currentEnrollmentDto.enrollmentDate;
        const endDate = await this.schoolToday(context);
        
        const attSummary = await this.attendanceService.getStudentAttendanceSummary(
          studentId,
          currentEnrollmentDto.schoolId,
          currentEnrollmentDto.academicYearId,
          startDate,
          endDate,
          context
        );
        attendanceSummary = {
          totalDays: attSummary.totalDays,
          present: attSummary.present,
          absent: attSummary.absent,
          late: attSummary.late,
          excused: attSummary.excused,
          attendanceRate: attSummary.attendanceRate,
        };
      } catch (error) {
        // Attendance may not be available, continue without it
        this.logger.debug(`No attendance data for student ${studentId}`);
      }
    }

    // Get student's current class sections (StudentSectionAssociations)
    let classrooms: Array<{ classroomId: string; name: string; subject?: string; teacherName?: string }> | undefined;
    if (currentEnrollmentDto) {
      try {
        const sectionEnrollments = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
          client,
          'GSI2',
          studentId,
          `SEC_ENROLL#${currentEnrollmentDto.academicYearId}#`,
          'begins_with',
          'isActive = :isActive AND tenantId = :tenantId',
          { ':isActive': true, ':tenantId': context.tenantId },
          undefined,
          100,
        );

        if (sectionEnrollments.items.length > 0) {
          // Attempt to resolve teacher names from section entities (best-effort).
          let teacherMap = new Map<string, string | undefined>();
          try {
            const sectionKeys = sectionEnrollments.items.map(se => ({
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.section(se.schoolId, se.sectionId),
            }));
            const sections = await this.dynamoDBClient.batchGetItems<CourseSection>(client, sectionKeys);
            teacherMap = new Map(
              sections.map(s => [s.entityKey.split('#').pop()!, s.primaryTeacherName]),
            );
          } catch (err) {
            this.logger.warn(`Failed to resolve teacher names for student ${studentId}: ${err}`);
          }

          classrooms = sectionEnrollments.items.map(se => ({
            classroomId: se.sectionId,
            name: se.sectionNumber || se.sectionId,
            subject: se.courseName,
            teacherName: teacherMap.get(se.sectionId) || undefined,
          }));
        }
      } catch (error) {
        this.logger.debug(`No section enrollment data for student ${studentId}`);
      }
    }


    // Use mapper to create profile response
    const profile = studentEntityToProfileDto(
      studentEntity,
      currentEnrollment,
      enrollmentHistory,
      attendanceSummary,
      classrooms,
    );
    return this.withMarkElsewhere(this.recordView(profile, studentEntity, context, { recordScope: readerScope, scopeRole, portal: portalReader }), studentEntity, context, portalReader, scopeRole);
  }

  /**
   * Find a student by external EMIS / government ID (GSI7 lookup).
   *
   * Returns the student entity if one exists with this emisStudentId within
   * the tenant, or null if none found. Used by:
   *   - `createStudent` for uniqueness validation before insert.
   *   - IEMIS import pipeline (P0.6) for dedup on re-import.
   *
   * Note: queries GSI7 which is a sparse index — only populated when
   * `emisStudentId` is set on the entity. Returns at most 1 row because
   * emisStudentId is unique-per-tenant (enforced at create time).
   */
  async findByEmisStudentId(
    tenantId: string,
    emisStudentId: string,
    jwtToken: string,
    /**
     * Optional pre-acquired client. When provided, skips the
     * TokenVendingMachine.assumeRole() call (~50ms per acquisition). Callers
     * that invoke this in a hot loop (e.g. `importStudentsIemis` dedup)
     * MUST pass a shared client — otherwise per-call STS auth dominates
     * wall-clock time and causes API-Gateway-adjacent proxy timeouts
     * (see Saraswati-pilot incident 2026-04-21: 779 calls × 55ms/call =
     * 40s, exceeding Vercel's 25s proxy timeout).
     */
    sharedClient?: Awaited<ReturnType<typeof this.dynamoDBClient.getClient>>,
  ): Promise<Student | null> {
    if (!emisStudentId) return null;
    const client = sharedClient ?? (await this.dynamoDBClient.getClient(tenantId, jwtToken));
    const gsi7pk = GSIKeyBuilder.emisStudent(tenantId, emisStudentId);
    const result = await this.dynamoDBClient.queryGSI<Student>(
      client,
      'GSI7',
      gsi7pk,
      undefined,
      'eq',
      undefined,
      undefined,
      undefined,
      1,
    );
    return result.items[0] ?? null;
  }

  /**
   * Validate that school exists in Identity service
   *
   * ARCHITECTURE: Cross-service validation via HTTP client with circuit breaker
   *
   * NOTE (P0.2/P0.4): `createStudent` no longer calls this helper — it calls
   * `identityClient.getSchool` directly to fetch `schoolCode` for the
   * studentNumber prefix, which gives us existence + schoolCode in one call.
   * This helper is retained for callers that only need existence (and for
   * tests that stub the HTTP client). See Step 7 / P0.7 for the fail-closed
   * refactor.
   */
  private async validateSchoolExists(schoolId: string, context: RequestContext): Promise<void> {
    try {
      const exists = await this.identityClient.validateSchoolExists(schoolId, {
        tenantId: context.tenantId,
        userId: context.userId,
        jwtToken: context.jwtToken,
        userRole: context.role,
        userName: context.username,
      });
      
      if (!exists) {
        this.logger.warn('Student creation attempted for non-existent school', {
          schoolId,
          tenantId: context.tenantId,
          userId: context.userId,
        });
        throw new BadRequestException(
          `School ${schoolId} does not exist. Please create the school first.`
        );
      }
    } catch (error: any) {
      // If it's already a BadRequestException, rethrow
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      // For other errors (service unavailable, etc.), log and allow (graceful degradation)
      // In production, you might want to fail closed instead
      this.logger.warn('Unable to validate school existence - proceeding with creation', {
        schoolId,
        tenantId: context.tenantId,
        error: error.message,
      });
    }
  }

  /**
   * Validate that a manually-provided student number is unique within the school.
   */
  private async validateStudentNumberUnique(
    client: any,
    tenantId: string,
    schoolId: string,
    studentNumber: string,
  ): Promise<void> {
    const gsi1pk = GSIKeyBuilder.schoolScope(tenantId, schoolId);

    // Every page: DynamoDB stops a Query at 1 MB before the filter runs, and
    // applies Limit before it too, so one page can miss a match.
    let taken = false;
    await forEachQueryPage<Student>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<Student>(
        client, 'GSI1', gsi1pk, 'STUDENT#', 'begins_with',
        'entityType = :entityType AND studentNumber = :studentNumber',
        { ':entityType': 'STUDENT', ':studentNumber': studentNumber },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, (items) => {
      if (items.length > 0) taken = true;
      return !taken;
    });

    if (taken) {
      throw new ConflictException(
        `Student number "${studentNumber}" is already in use at this school`,
      );
    }
  }

  /**
   * Check for duplicate students by firstName, lastName, dateOfBirth.
   * Supports exact and fuzzy matching with confidence levels.
   */
  async checkDuplicate(
    firstName: string,
    lastName: string,
    dateOfBirth: string,
    schoolId: string,
    context: RequestContext
  ): Promise<{ exists: boolean; matches: StudentResponseDto[] }> {
    this.logger.debug(`checkDuplicate: entry, schoolId=${schoolId}`);
    const duplicates = await this.checkDuplicateDetailed(firstName, lastName, dateOfBirth, schoolId, context);
    const allMatches = duplicates.filter(d => d.confidence !== 'low');
    this.logger.debug(`checkDuplicate: matchCount=${allMatches.length} (total candidates=${duplicates.length})`);
    return {
      exists: allMatches.length > 0,
      matches: allMatches.map(d => d.student),
    };
  }

  /**
   * ACAD-5.B05 (ADR-08) — records at the school that may be the same child,
   * by the shared matching rule (`student-matching.ts`): every status,
   * students who left included, across every page of the roster. A guardian
   * phone corroborates a name match and never matches alone. Leavers carry
   * the calendar year of their last exit from the school.
   */
  async checkDuplicateDetailed(
    firstName: string,
    lastName: string,
    dateOfBirth: string,
    schoolId: string,
    context: RequestContext,
    options: { guardianPhones?: string[]; withExitYear?: boolean } = {},
  ): Promise<Array<{ student: StudentResponseDto; confidence: MatchConfidence; reason: string; reasons: MatchReasonCode[]; exitYear?: string }>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const roster = await this.schoolRoster(client, context.tenantId, schoolId);
    const input = { firstName, lastName, dateOfBirth, guardianPhones: options.guardianPhones };
    const matches = roster
      .filter((s) => !s.mergedIntoStudentId)
      .map((s) => ({ s, m: matchStudent(input, s) }))
      .filter((x): x is { s: Student; m: StudentMatch } => !!x.m)
      .sort((a, b) => byConfidence(a.m, b.m));
    const out = [];
    for (const { s, m } of matches) {
      out.push({
        student: await this.toStudentResponse(s, context, schoolId),
        confidence: m.confidence,
        reason: m.reason,
        reasons: m.reasons,
        ...(options.withExitYear && LEFT_STATUSES.has(s.status) && { exitYear: await this.exitYear(client, context.tenantId, s.studentId, schoolId) }),
      });
    }
    return out;
  }

  /**
   * ACAD-5.B05 (#1258.3) — every group of records at the school that may be
   * the same child: records linked by a high or medium match under the same
   * rule as the duplicate check, strongest group first, paged by offset with
   * the total. School-wide readers only.
   */
  async findDuplicateCandidates(
    schoolId: string,
    context: RequestContext,
    limit = 50,
    cursor?: string,
  ): Promise<PaginatedResult<DuplicateCandidateGroupWithSectionDto>> {
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'DUPLICATE_CANDIDATES_SCHOOL_ONLY', message: 'Duplicate candidates are read school-wide', meta: { schoolId } });
    }
    const q = listFingerprint(schoolId, { read: 'duplicate-candidates' });
    const offset = cursor ? Number(decodeKey(cursor, { expected: { q }, keys: ['o', 'q'] })!.o) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new BadRequestException('Invalid cursor');

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const dismissOn = await academicFlagOn('acadDuplicateDismiss', context.tenantId);
    const [roster, dismissed] = await Promise.all([
      this.schoolRoster(client, context.tenantId, schoolId),
      dismissOn ? this.dismissedPairs(client, context.tenantId, schoolId) : undefined,
    ]);
    const groups = duplicateGroups(roster.filter((s) => !s.mergedIntoStudentId), dismissed);
    const page = groups.slice(offset, offset + clampLimit(limit));
    const items = dismissOn ? await this.withCurrentSection(client, schoolId, context, scope, page) : page;
    const next = offset + items.length;
    const hasMore = next < groups.length;
    return { items, hasMore, total: groups.length, ...(hasMore && { lastEvaluatedKey: encodeKey({ o: next, q }) }) };
  }

  /**
   * "Not the same student": the pair stays out of the school's duplicate
   * candidates from now on. Idempotent; the first dismissal's time is kept.
   * Tenant admin, principal and vice principal, by the role being acted in.
   */
  async dismissDuplicate(dto: DuplicateDismissDto, context: RequestContext): Promise<DuplicateDismissResponseDto> {
    if (!(await academicFlagOn('acadDuplicateDismiss', context.tenantId))) {
      throw new NotFoundException({ code: 'DUPLICATE_DISMISS_DISABLED', message: 'Dismissing duplicate candidates is not turned on for this tenant', meta: { flag: 'acadDuplicateDismiss' } });
    }
    const { schoolId } = dto;
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const role = context.role === 'TenantAdmin' ? 'TenantAdmin' : scope.role;
    if (scope.type !== 'school' || !role || !DUPLICATE_DISMISS_ROLES.has(role)) {
      throw new ForbiddenException({ code: 'DUPLICATE_DISMISS_LEADERS_ONLY', message: 'Only an administrator, principal or vice principal can dismiss a duplicate', meta: { schoolId } });
    }
    const studentIds = [...dto.studentIds].sort((a, b) => a.localeCompare(b)) as [string, string];
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const students = await Promise.all(studentIds.map((id) =>
      this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(id))));
    students.forEach((s, i) => {
      if (!s) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found', meta: { studentId: studentIds[i] } });
      if (s.primarySchoolId !== schoolId) {
        throw new ForbiddenException({ code: 'STUDENT_OTHER_SCHOOL', message: 'Both records must belong to this school', meta: { studentId: studentIds[i] } });
      }
    });

    const entityKey = `${duplicateDismissalPrefix(schoolId)}${duplicatePairKey(...studentIds)}`;
    const read = () => this.dynamoDBClient.getItem<{ createdAt: string }>(client, context.tenantId, entityKey, true);
    const existing = await read();
    if (existing) return { schoolId, studentIds, dismissedAt: existing.createdAt };

    const now = new Date().toISOString();
    const row = {
      tenantId: context.tenantId, entityKey, entityType: 'STUDENT_DUPLICATE_DISMISSAL',
      schoolId, studentIds, createdAt: now, createdBy: context.userId,
    };
    try {
      await this.academicAudit().commit(client, context,
        [{ Put: { TableName: this.dynamoDBClient.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }],
        [{ schoolId, action: 'STUDENT_DUPLICATE_DISMISSED', target: { type: 'Student', id: studentIds[0] }, after: { otherStudentId: studentIds[1] } }]);
    } catch (error) {
      // Someone else dismissed the same pair between the read and the write.
      const raced = (error as { name?: string }).name === 'TransactionCanceledException' ? await read() : undefined;
      if (!raced) throw error;
      return { schoolId, studentIds, dismissedAt: raced.createdAt };
    }
    return { schoolId, studentIds, dismissedAt: now };
  }

  private async dismissedPairs(client: DynamoDBDocumentClient, tenantId: string, schoolId: string): Promise<Set<string>> {
    const rows = await queryEveryPage<{ studentIds: [string, string] }>(async (startKey, limit) => {
      const r = await this.dynamoDBClient.query<{ studentIds: [string, string] }>(
        client, tenantId, duplicateDismissalPrefix(schoolId), undefined, undefined, undefined, limit, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return new Set(rows.map((r) => duplicatePairKey(...r.studentIds)));
  }

  /**
   * Each candidate's section letter and grade level for the current year, from
   * one read of the year's enrollments and the cached school-wide classroom
   * reads. Without a current year nothing is attached.
   */
  private async withCurrentSection(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
    scope: DataScope,
    groups: DuplicateCandidateGroupDto[],
  ): Promise<DuplicateCandidateGroupWithSectionDto[]> {
    if (groups.length === 0) return groups;
    const yearId = await this.currentYearId(schoolId, context);
    if (!yearId) return groups;
    const ids = new Set(groups.flatMap((g) => g.students.map((s) => s.studentId)));
    const [sections, enrollments] = await Promise.all([
      this.loadClassSections(client, schoolId, ids, scope, context, yearId),
      queryEveryPage<Enrollment>(async (startKey, limit) => {
        const r = await this.dynamoDBClient.queryGSI<Enrollment>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${yearId}#`, 'begins_with',
          'entityType = :entityType', { ':entityType': 'ENROLLMENT' }, undefined, limit, true, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }, 1000),
    ]);
    const grades = new Map(enrollments.map((e) => [e.studentId, e.gradeLevel]));
    return groups.map((g) => ({
      ...g,
      students: g.students.map((s) => {
        const sectionName = sections.get(s.studentId);
        const gradeLevel = grades.get(s.studentId);
        return { ...s, ...(sectionName && { sectionName }), ...(gradeLevel && { gradeLevel }) };
      }),
    }));
  }

  /** Every student row on the school's roster (GSI1), every status, every page. */
  private async schoolRoster(client: DynamoDBDocumentClient, tenantId: string, schoolId: string): Promise<Student[]> {
    const gsi1pk = GSIKeyBuilder.schoolScope(tenantId, schoolId);
    return queryEveryPage<Student>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<Student>(
        client, 'GSI1', gsi1pk, 'STUDENT#', 'begins_with', 'entityType = :entityType', { ':entityType': 'STUDENT' },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 1000);
  }

  /** The calendar year of the student's latest exit from the school, from their enrollments there. */
  private async exitYear(client: DynamoDBDocumentClient, tenantId: string, studentId: string, schoolId: string): Promise<string | undefined> {
    const exits = (await this.enrollmentsAtSchool(client, tenantId, studentId, schoolId))
      .map((e) => e.exitWithdrawDate ?? e.withdrawalDate ?? e.endDate)
      .filter((d): d is string => !!d)
      .sort();
    return exits.length ? exits[exits.length - 1].slice(0, 4) : undefined;
  }

  // ============================================================================
  // CSV IMPORT (Sprint 4 - Task 4.9a)
  // ============================================================================

  /**
   * Bulk import students from parsed CSV rows (`POST /academics/students/import`).
   * ACAD-6.B06 (#1263.1): every row is classified once by
   * `classifyGenericRows` (ADR-08), so the dry run reports exactly what the
   * import then does. Up to 200 rows synchronously; a dry run reads up to
   * 1000 and writes nothing.
   */
  async importStudents(
    rows: Array<Record<string, unknown>>,
    schoolId: string,
    context: RequestContext,
    options: { dryRun?: boolean; enrollInAcademicYearId?: string } = {},
  ): Promise<GenericImportResultDto> {
    this.logger.debug(`importStudents: entry, schoolId=${schoolId}, rowCount=${rows?.length || 0} dryRun=${!!options.dryRun}`);
    this.checkGenericImportSize(rows, options.dryRun ? GENERIC_IMPORT_MAX_ROWS : GENERIC_IMPORT_SYNC_MAX_ROWS);
    await this.validateSchoolExists(schoolId, context);
    await this.studentCapGate.check(context.tenantId, context.jwtToken, rows.length);
    const result = await this.runGenericImport(rows, schoolId, context, options);
    this.logger.log(`CSV Import${options.dryRun ? ' (dry run)' : ''}: ${result.imported} imported, ${result.skipped} skipped, ${result.errors.length} errors, ${result.duplicates.length} duplicate flags`);
    return result;
  }

  private checkGenericImportSize(rows: unknown[] | undefined, max: number): void {
    if (!rows || rows.length === 0) {
      throw new BadRequestException('No student data provided');
    }
    if (rows.length > max) {
      throw new BadRequestException(`Maximum ${max} students per import`);
    }
  }

  /**
   * ACAD-6.B06 — queue a background generic import of up to 1000 rows. The
   * school and the enrollment year are checked before the job is written, so
   * the caller gets a 400 rather than a failed job.
   */
  async startGenericImportJob(
    rows: Array<Record<string, unknown>>,
    schoolId: string,
    context: RequestContext,
    enrollInAcademicYearId?: string,
  ): Promise<IemisImportJob> {
    this.checkGenericImportSize(rows, GENERIC_IMPORT_MAX_ROWS);
    await this.validateSchoolExists(schoolId, context);
    await this.studentCapGate.check(context.tenantId, context.jwtToken, rows.length);
    if (enrollInAcademicYearId) await this.activeImportYear(schoolId, enrollInAcademicYearId, context);
    return this.iemisImportJobsService.create(schoolId, rows.length, context, enrollInAcademicYearId, 'generic');
  }

  /** ACAD-6.B06 — the background generic import: the same run as the synchronous one, recorded on the job row. */
  async executeGenericImportAsync(
    jobId: string,
    rows: Array<Record<string, unknown>>,
    schoolId: string,
    context: RequestContext,
    enrollInAcademicYearId?: string,
  ): Promise<void> {
    const startMs = Date.now();
    const jobCtx = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken };
    let result: GenericImportResultDto | undefined;
    try {
      try {
        await this.iemisImportJobsService.markRunning(jobId, jobCtx);
      } catch (err) {
        // Another delivery claimed the job: it is that run's to finish, not this one's to fail.
        if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
          this.logger.warn(`executeGenericImportAsync: jobId=${jobId} already claimed; this delivery is dropped`);
          return;
        }
        throw err;
      }
      result = await this.runGenericImport(rows, schoolId, context, { enrollInAcademicYearId });
      await this.iemisImportJobsService.markCompleted(jobId, { ...genericJobCounts(result), durationMs: Date.now() - startMs }, jobCtx);
    } catch (err) {
      const errMessage = (err as Error)?.message ?? 'Unknown error';
      const partial = result ? genericJobCounts(result) : { studentsCreated: 0, studentsEnrolled: 0, failed: 0, skipped: 0, findings: [], duplicates: [] };
      const fail = (outcome: typeof partial) => this.iemisImportJobsService.markFailed(jobId, errMessage, { ...outcome, durationMs: Date.now() - startMs }, jobCtx);
      // Whatever the row outcomes do to the write, the job must not stay `running`.
      await fail(partial).catch(() => fail({ ...partial, rowOutcomes: undefined })).catch((markErr) => {
        this.logger.error(`markFailed itself failed for jobId=${jobId} — original error: ${errMessage} — markFailed error: ${(markErr as Error).message}`);
      });
    }
  }

  /** The academic year an import enrolls into: it must exist at the school and be active. */
  private async activeImportYear(schoolId: string, yearId: string, context: RequestContext): Promise<AcademicYearResponse> {
    const years = await this.identityClient.getAcademicYears(schoolId, { tenantId: context.tenantId, jwtToken: context.jwtToken } as never);
    const found = years.find((y) => y.yearId === yearId);
    if (!found) throw new BadRequestException(`enrollInAcademicYearId ${yearId} not found for school ${schoolId}`);
    if (found.status !== 'active') {
      throw new BadRequestException(`Academic year must be in 'active' status for enrollment-on-import (got '${found.status}')`);
    }
    return found;
  }

  /**
   * Classify every row against the whole roster (one full read), then, unless
   * a dry run, create the `new` rows in batches of 10 and, with a year,
   * enroll each created student. A row whose create fails becomes `fix`
   * with the reason; an enrollment failure is kept as a reason on the
   * created row.
   */
  private async runGenericImport(
    rows: Array<Record<string, unknown>>,
    schoolId: string,
    context: RequestContext,
    options: { dryRun?: boolean; enrollInAcademicYearId?: string },
  ): Promise<GenericImportResultDto> {
    const year = options.enrollInAcademicYearId ? await this.activeImportYear(schoolId, options.enrollInAcademicYearId, context) : undefined;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // ACAD-6.B06 — a row naming the same child as an earlier row is held back only under enforce.
    const repeatedMode = await academicFlag('acadImportRepeatedRows', context.tenantId);
    const returning = await this.importReturningMatch(context.tenantId);
    const classrooms = year && rows.some((r) => String(r.section ?? r.sectionName ?? '').trim())
      ? classroomIndex(await this.importClassrooms().openClassroomsInYear(schoolId, year.yearId, context))
      : undefined;
    const classified = classifyGenericRows(rows, schoolId, await this.schoolRoster(client, context.tenantId, schoolId), {
      holdRepeatedRows: repeatedMode === 'enforce',
      ...(returning && { returning: { yearChosen: !!year } }),
      ...(classrooms && { classrooms }),
    });
    if (classified.some((r) => r.reasons.some((x) => x.code === 'repeated_in_file'))) {
      flaggedRefusal(repeatedMode, 'AcadImportRepeatedRows', { Route: options.dryRun ? 'students.import.dryRun' : 'students.import' });
    }
    let enrolled = 0;
    let placed = 0;
    if (!options.dryRun) {
      const schoolCache = new RequestScopedSchoolCache(this.identityClient);
      const toCreate = classified.filter((r) => r.outcome === 'new');
      const BATCH_SIZE = 10;
      for (let i = 0; i < toCreate.length; i += BATCH_SIZE) {
        const batch = toCreate.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(batch.map((r) => this.createStudent(r.dto!, context, schoolCache)));
        for (const [j, res] of results.entries()) {
          const r = batch[j];
          if (res.status === 'rejected') {
            r.outcome = 'fix';
            r.reasons.push({ code: 'create_failed', field: 'general', message: (res.reason as Error)?.message || 'Failed to create student' });
            continue;
          }
          r.studentId = res.value.studentId;
          if (!year) continue;
          try {
            await this.enrollmentService.createEnrollmentForImport({
              studentId: res.value.studentId,
              studentName: `${res.value.firstName} ${res.value.lastName}`.trim(),
              schoolId,
              gradeLevel: res.value.currentGradeLevel,
              year,
              sharedClient: client,
              context,
            });
            enrolled++;
          } catch (enrollErr) {
            r.reasons.push({ code: 'enrollment_failed', field: 'enrollment', message: `Student created but enrollment failed: ${(enrollErr as Error).message}` });
            continue;
          }
          if (await this.placeImportRow(r, schoolId, context)) placed++;
        }
      }
      if (year) {
        const returningRows = classified.filter((r) => r.outcome === 'update');
        enrolled += await this.reEnrollImportRows(returningRows, schoolId, year, context);
        const toPlace = [...returningRows.filter((x) => x.outcome === 'update'), ...classified.filter((r) => r.outcome === 'skip' && r.sectionIds?.length)];
        for (const r of toPlace) {
          if (await this.placeImportRow(r, schoolId, context)) placed++;
        }
      }
    }
    return genericImportResult(classified, !!options.dryRun, enrolled, classrooms ? placed : undefined);
  }

  private importClassrooms(): SectionsService {
    if (!this.sectionsService) throw new Error('SectionsService is not wired into StudentsService');
    return this.sectionsService;
  }

  /**
   * Join an import row's student to each classroom of its section, through
   * the one-student enroll with all its checks. A classroom the student is
   * already in counts as joined, so a rerun converges. A refusal is kept on
   * the row as a warning; the student and their year enrollment stay.
   * Returns whether the student is in at least one of the classrooms.
   */
  private async placeImportRow(r: ClassifiedRow, schoolId: string, context: RequestContext): Promise<boolean> {
    if (!r.sectionIds?.length || !r.studentId) return false;
    if (!this.sectionEnrollmentService) throw new Error('SectionEnrollmentService is not wired into StudentsService');
    const refused: string[] = [];
    for (const sectionId of r.sectionIds) {
      try {
        await this.sectionEnrollmentService.enrollStudent(sectionId, schoolId, r.studentId, context);
      } catch (err) {
        const code = (err as { response?: { code?: string } }).response?.code;
        if (code === 'SECTION_STUDENT_ALREADY_ENROLLED') continue;
        refused.push(code ?? (err as Error).message);
      }
    }
    if (refused.length) {
      r.reasons.push({ code: 'section_enroll_failed', field: 'section', message: `Joined ${r.sectionIds.length - refused.length} of ${r.sectionIds.length} classrooms; refused: ${[...new Set(refused)].join(', ')}` });
    }
    return refused.length < r.sectionIds.length;
  }

  /** ACAD-6.B07 (#1263.2) — whether imports re-enroll a returning student's record (`acadImportReturningMatch`, default off). */
  private async importReturningMatch(tenantId: string): Promise<boolean> {
    return academicFlagOn('acadImportReturningMatch', tenantId);
  }

  /** The entry date of an import into `year`: today, or the year's start when it has not begun. */
  private importEntryDate(year: AcademicYearResponse, today: string): string {
    return today < year.startDate ? year.startDate : today;
  }

  /** #1967 — the school's today in the tenant's timezone; the UTC date is a day behind Nepal until 05:45. */
  private async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null) ?? null);
  }

  /**
   * ACAD-6.B07 — re-enroll each returning row's existing record by the
   * ACAD-5.B04 path (a new association on the same Student, audited in its
   * own transaction). A refused or failed re-enroll turns the row into a fix
   * with the reason. Returns how many were re-enrolled.
   */
  private async reEnrollImportRows(rows: Array<{ outcome: string; studentId?: string; reEnrollGrade?: string; emisStudentId?: string; reasons: Array<{ code: string; field?: string; message: string }> }>, schoolId: string, year: AcademicYearResponse, context: RequestContext): Promise<number> {
    let done = 0;
    const today = await this.schoolToday(context);
    for (const r of rows) {
      try {
        await this.enrollmentService.reEnrollStudent(
          schoolId, year.yearId, r.studentId!, { gradeLevel: r.reEnrollGrade!, entryDate: this.importEntryDate(year, today), enrollmentType: 'returning' }, context,
          r.emisStudentId ? { emisStudentId: r.emisStudentId } : {},
        );
        done++;
      } catch (err) {
        r.outcome = 'fix';
        const code = (err as { response?: { code?: string } }).response?.code;
        r.reasons.push({ code: 'reenroll_failed', field: 'reEnroll', message: `${code ? `${code}: ` : ''}${(err as Error).message}` });
      }
    }
    return done;
  }

  /**
   * ACAD-6.B07 (#1263.2, ADR-08) — with `acadImportReturningMatch` on, the
   * register rows that are students who left: a verified EMIS id match whose
   * record left (today skipped as a duplicate), or a row without one whose
   * only high-confidence match (name and birthday, the guardian phone
   * corroborating) is a leaver. Those come out of `duplicates`/`toImport` as
   * `returning`; a row matching several records, one a leaver, is held with a
   * warning for an explicit choice. Off: nothing changes.
   */
  private async iemisReturningRows(
    toImport: IemisTransformResult[],
    duplicates: Array<{ row: number; emisStudentId: string; existingStudentId: string }>,
    byRow: Map<number, IemisTransformResult>,
    schoolId: string,
    client: DynamoDBDocumentClient,
    context: RequestContext,
  ): Promise<{ toImport: IemisTransformResult[]; duplicates: typeof duplicates; returning: Array<{ row: number; emisStudentId?: string; existingStudentId: string; t: IemisTransformResult }>; findings: IemisFinding[] }> {
    if (!(await this.importReturningMatch(context.tenantId))) return { toImport, duplicates, returning: [], findings: [] };
    const roster = (await this.schoolRoster(client, context.tenantId, schoolId)).filter((s) => !s.mergedIntoStudentId);
    const returning: Array<{ row: number; emisStudentId?: string; existingStudentId: string; t: IemisTransformResult }> = [];
    const findings: IemisFinding[] = [];
    const keptDuplicates: typeof duplicates = [];
    for (const d of duplicates) {
      const existing = roster.find((s) => s.studentId === d.existingStudentId)
        ?? await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(d.existingStudentId));
      if (existing && returningMatch([{ student: existing }]) && byRow.get(d.row)) returning.push({ ...d, t: byRow.get(d.row)! });
      else keptDuplicates.push(d);
    }
    const keptImport: IemisTransformResult[] = [];
    for (const t of toImport) {
      const dto = t.dto!;
      const phones = (dto.guardians ?? []).flatMap((g) => [g.phone, g.alternatePhone]).filter((p): p is string => !!p);
      const high = roster
        .map((student) => ({ student, match: matchStudent({ firstName: dto.firstName, lastName: dto.lastName, dateOfBirth: dto.dateOfBirth, guardianPhones: phones }, student) }))
        .filter((m) => m.match?.confidence === 'high');
      const back = returningMatch(high);
      if (back === 'ambiguous') {
        findings.push({ row: t.row, field: 'match', level: 'warn', message: 'The row matches more than one record, one of them a student who left; not imported: re-enroll or admit them one by one' });
      } else if (back && t.emisStudentId && high[0].student.emisStudentId && high[0].student.emisStudentId !== t.emisStudentId) {
        findings.push({ row: t.row, field: 'match', level: 'warn', message: 'The row matches a student who left by name and birthday, but their EMIS id is another one; not imported: check whether it is the same child' });
      } else if (back) {
        returning.push({ row: t.row, ...(t.emisStudentId && { emisStudentId: t.emisStudentId }), existingStudentId: back.studentId, t });
      } else {
        keptImport.push(t);
      }
    }
    return { toImport: keptImport, duplicates: keptDuplicates, returning, findings };
  }

  /**
   * Bulk import students from IEMIS (Nepal government EMIS) CSV rows.
   *
   * Project Midnight Lockin P0.6 — PABSON pilot for Saraswati English
   * Boarding School (779 rows).
   *
   * Flow:
   *   1. Validate row-count cap (max 1000 per request for IEMIS)
   *   2. Fetch the destination school (via identity client) to get
   *      `emisSchoolCode` for row-level mismatch warnings.
   *   3. Phase 1: transform every row in memory (pure, no I/O).
   *   4. Phase 2: dedup transformed rows against existing EMIS student IDs
   *      via GSI7 (O(N) queries, not O(N²) scans — a dramatic improvement
   *      over the generic importer's FN+LN+DOB dedup).
   *   5. Phase 3 (unless dryRun): persist remaining rows via `createStudent`
   *      in batches of 10 with `Promise.allSettled`.
   *
   * Returns a structured result with row-level findings (errors + warnings).
   * `dryRun: true` short-circuits before Phase 3 so operators can preview a
   * large import without committing — recommended for the 779-row Saraswati
   * go-live rehearsal.
   *
   * Archetype gate: the transformer hardcodes `archetype: 'PABSON'`. This
   * endpoint is PABSON-specific by design — the UI/API only surfaces it for
   * PABSON tenants. Grade validation and BS date conversion rely on this.
   */
  async importStudentsIemis(
    rows: IemisRow[],
    schoolId: string,
    context: RequestContext,
    options: { dryRun?: boolean } = {},
  ): Promise<{
    succeeded: number;
    failed: number;
    skipped: number;
    findings: IemisFinding[];
    duplicates: Array<{ row: number; emisStudentId: string; existingStudentId: string }>;
    /** ACAD-6.B07 — students who left, re-enrolled by the background job when it has a year. */
    returning: Array<{ row: number; emisStudentId?: string; existingStudentId: string }>;
  }> {
    const startMs = Date.now();
    this.logger.log(
      `importStudentsIemis: entry schoolId=${schoolId} rows=${rows?.length ?? 0} dryRun=${!!options.dryRun}`,
    );

    if (!rows || rows.length === 0) {
      throw new BadRequestException('No student data provided');
    }
    if (rows.length > 1000) {
      throw new BadRequestException('Maximum 1000 students per IEMIS import');
    }

    // Fetch school — gets us `schoolCode` for studentNumber (used inside
    // createStudent) AND `emisSchoolCode` for the row-level mismatch check.
    //
    // `schoolCache` is the S0.5 per-request cache: the initial read below
    // warms it; every subsequent createStudent call in this import reuses
    // the same in-flight promise / resolved value instead of hitting the
    // identity service again. Collapses 779 HTTP round-trips to 1.
    const schoolCache = new RequestScopedSchoolCache(this.identityClient);
    const identityContext = {
      tenantId: context.tenantId,
      userId: context.userId,
      jwtToken: context.jwtToken,
      userRole: context.role,
      userName: context.username,
    };
    const school = await schoolCache.getSchool(schoolId, identityContext);

    // ── Phase 1: transform every row (pure, no I/O) ──
    const transforms: IemisTransformResult[] = rows.map((row, idx) =>
      transformIemisRow(row, idx + 1, {
        archetype: 'PABSON',
        schoolId,
        expectedIemisSchoolCode: school.emisSchoolCode,
      }),
    );

    const findings: IemisFinding[] = transforms.flatMap((t) => t.findings);
    const failed = transforms.filter((t) => t.dto === null).length;

    // ── Phase 2: dedup against existing emisStudentIds via GSI7 ──
    //
    // Parallelized in batches + shared tenant-scoped DDB client.
    //
    // Saraswati-pilot incident 2026-04-21: the original implementation ran
    // N sequential `findByEmisStudentId()` calls. Each call internally did
    // `DynamoDBClientService.getClient()` → TokenVendingMachine.assumeRole()
    // → STS (~50ms per acquisition, no cache). For 779 rows that was
    //   779 × 55ms ≈ 40 seconds — past Vercel's 25s proxy timeout AND API
    // Gateway's 29s hard integration cap. Symptom: opaque 504 "upstream
    // request timeout" from Vercel while the backend silently completed.
    //
    // Fix: acquire ONE tenant-scoped client up front, pass it to every
    // dedup call via the new `sharedClient` parameter. That turns
    // "N STS + N DDB" into "1 STS + N DDB" — the 779-row case drops from
    // 40s to <3s. The batching below is kept (prevents DDB
    // on-demand-read bursts); without the shared client it was pointless.
    const sharedClient = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );
    const validTransforms = transforms.filter((t) => t.dto !== null);
    const duplicates: Array<{ row: number; emisStudentId: string; existingStudentId: string }> = [];
    const toImport: IemisTransformResult[] = [];
    const DEDUP_BATCH_SIZE = 20;

    for (let i = 0; i < validTransforms.length; i += DEDUP_BATCH_SIZE) {
      const batch = validTransforms.slice(i, i + DEDUP_BATCH_SIZE);
      const lookups = await Promise.all(
        batch.map(async (t) => {
          if (!t.emisStudentId) return { t, existing: null as Student | null };
          const existing = await this.findByEmisStudentId(
            context.tenantId,
            t.emisStudentId,
            context.jwtToken,
            sharedClient,
          );
          return { t, existing };
        }),
      );
      for (const { t, existing } of lookups) {
        if (existing && t.emisStudentId) {
          duplicates.push({
            row: t.row,
            emisStudentId: t.emisStudentId,
            existingStudentId: existing.studentId,
          });
        } else {
          toImport.push(t);
        }
      }
    }

    const back = await this.iemisReturningRows(toImport, duplicates, new Map(validTransforms.map((t) => [t.row, t])), schoolId, sharedClient, context);
    toImport.splice(0, toImport.length, ...back.toImport);
    duplicates.splice(0, duplicates.length, ...back.duplicates);
    findings.push(...back.findings);
    const returning = back.returning.map((r) => ({ row: r.row, ...(r.emisStudentId && { emisStudentId: r.emisStudentId }), existingStudentId: r.existingStudentId }));
    const held = back.findings.length + returning.length;

    // Dry-run short-circuit — no DDB writes.
    if (options.dryRun) {
      const durationMs = Date.now() - startMs;
      this.logger.log(
        `importStudentsIemis(dryRun): transformed=${rows.length} valid=${validTransforms.length} ` +
          `would-import=${toImport.length} would-skip=${duplicates.length} returning=${returning.length} failed=${failed} ` +
          `findings=${findings.length} durationMs=${durationMs}`,
      );
      return { succeeded: 0, failed, skipped: duplicates.length + held, findings, duplicates, returning };
    }

    // ── Phase 3: persist in batches of 10 ──
    let succeeded = 0;
    let runtimeFailed = 0;
    const BATCH_SIZE = 10;
    for (let i = 0; i < toImport.length; i += BATCH_SIZE) {
      const batch = toImport.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((t) => this.createStudent(t.dto!, context, schoolCache)),
      );
      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        if (result.status === 'fulfilled') {
          succeeded++;
        } else {
          runtimeFailed++;
          findings.push({
            row: batch[j].row,
            field: 'create',
            level: 'error',
            message: (result as PromiseRejectedResult).reason?.message || 'createStudent failed',
          });
        }
      }
    }

    const durationMs = Date.now() - startMs;
    const cacheStats = schoolCache.stats();
    this.logger.log(
      `importStudentsIemis: succeeded=${succeeded} failed=${failed + runtimeFailed} ` +
        `skipped=${duplicates.length} findings=${findings.length} durationMs=${durationMs} ` +
        `schoolCacheHits=${cacheStats.hits} schoolCacheMisses=${cacheStats.misses}`,
    );

    return {
      succeeded,
      failed: failed + runtimeFailed,
      skipped: duplicates.length + held,
      findings,
      duplicates,
      returning,
    };
  }

  /**
   * Async worker for the IEMIS import. Writes progress to the IemisImportJob
   * row identified by `jobId`; the controller already returned 202 to the
   * client. Errors are caught and finalize the job as `failed`. Successful
   * completion finalizes as `succeeded`.
   *
   * When `enrollInAcademicYearId` is set, every successfully created Student
   * also gets a SchoolEnrollment for that year. The AY is validated ONCE
   * up front; per-row enrollment failures are recorded as warning findings
   * and don't fail the job (partial-success — student created without
   * enrollment is recoverable).
   */
  async executeIemisImportAsync(
    jobId: string,
    rows: IemisRow[],
    schoolId: string,
    context: RequestContext,
    enrollInAcademicYearId?: string,
  ): Promise<void> {
    const startMs = Date.now();
    const findings: IemisFinding[] = [];
    const duplicates: Array<{ row: number; emisStudentId: string; existingStudentId: string }> = [];
    let studentsCreated = 0;
    let studentsEnrolled = 0;
    let failed = 0;
    let heldRows = 0;

    const jobCtx = {
      tenantId: context.tenantId,
      userId: context.userId,
      jwtToken: context.jwtToken,
    };

    try {
      await this.iemisImportJobsService.markRunning(jobId, jobCtx);

      this.logger.log(
        `executeIemisImportAsync: start jobId=${jobId} schoolId=${schoolId} rows=${rows.length} ` +
          `enrollInAcademicYearId=${enrollInAcademicYearId ?? 'none'}`,
      );

      // ── Validate enrollInAcademicYearId once if provided ──
      let preValidatedYear: import('../common/services/identity-client.service').AcademicYearResponse | undefined;
      if (enrollInAcademicYearId) {
        const years = await this.identityClient.getAcademicYears(schoolId, {
          tenantId: context.tenantId,
          jwtToken: context.jwtToken,
        } as any);
        const found = years.find((y) => y.yearId === enrollInAcademicYearId);
        if (!found) {
          throw new BadRequestException(
            `enrollInAcademicYearId ${enrollInAcademicYearId} not found for school ${schoolId}`,
          );
        }
        if (found.status !== 'active') {
          throw new BadRequestException(
            `Academic year must be in 'active' status for enrollment-on-import (got '${found.status}')`,
          );
        }
        preValidatedYear = found;
        this.logger.log(
          `executeIemisImportAsync: AY validated jobId=${jobId} yearId=${found.yearId} ` +
            `name="${found.name}" range=${found.startDate}..${found.endDate}`,
        );
      }

      // ── Phase 1: transform every row (pure, no I/O) ──
      const schoolCache = new RequestScopedSchoolCache(this.identityClient);
      const identityContext = {
        tenantId: context.tenantId,
        userId: context.userId,
        jwtToken: context.jwtToken,
        userRole: context.role,
        userName: context.username,
      };
      const school = await schoolCache.getSchool(schoolId, identityContext);

      const transforms: IemisTransformResult[] = rows.map((row, idx) =>
        transformIemisRow(row, idx + 1, {
          archetype: 'PABSON',
          schoolId,
          expectedIemisSchoolCode: school.emisSchoolCode,
        }),
      );
      findings.push(...transforms.flatMap((t) => t.findings));
      failed = transforms.filter((t) => t.dto === null).length;

      // ── Phase 2: GSI7 dedup against existing emisStudentIds ──
      const sharedClient = await this.dynamoDBClient.getClient(
        context.tenantId,
        context.jwtToken,
      );
      const validTransforms = transforms.filter((t) => t.dto !== null);
      const toImport: IemisTransformResult[] = [];
      const DEDUP_BATCH_SIZE = 20;

      for (let i = 0; i < validTransforms.length; i += DEDUP_BATCH_SIZE) {
        const batch = validTransforms.slice(i, i + DEDUP_BATCH_SIZE);
        const lookups = await Promise.all(
          batch.map(async (t) => {
            if (!t.emisStudentId) return { t, existing: null as Student | null };
            const existing = await this.findByEmisStudentId(
              context.tenantId,
              t.emisStudentId,
              context.jwtToken,
              sharedClient,
            );
            return { t, existing };
          }),
        );
        for (const { t, existing } of lookups) {
          if (existing && t.emisStudentId) {
            duplicates.push({
              row: t.row,
              emisStudentId: t.emisStudentId,
              existingStudentId: existing.studentId,
            });
          } else {
            toImport.push(t);
          }
        }
      }

      // ── ACAD-6.B07: students who left are re-enrolled on their record, not created again ──
      const back = await this.iemisReturningRows(toImport, duplicates, new Map(validTransforms.map((t) => [t.row, t])), schoolId, sharedClient, context);
      toImport.splice(0, toImport.length, ...back.toImport);
      duplicates.splice(0, duplicates.length, ...back.duplicates);
      findings.push(...back.findings);
      heldRows = back.findings.length;
      for (const r of back.returning) {
        if (!preValidatedYear) {
          heldRows++;
          findings.push({ row: r.row, field: 'reEnroll', level: 'warn', message: 'A student who left: choose the academic year to re-enroll them into' });
          continue;
        }
        const attempt = { outcome: 'update', studentId: r.existingStudentId, reEnrollGrade: r.t.dto!.currentGradeLevel, emisStudentId: r.emisStudentId, reasons: [] as Array<{ code: string; field?: string; message: string }> };
        if (await this.reEnrollImportRows([attempt], schoolId, preValidatedYear, context)) {
          studentsEnrolled++;
          findings.push({ row: r.row, field: 'reEnroll', level: 'warn', message: 'A student who left: the existing record was re-enrolled' });
        } else {
          failed++;
          findings.push({ row: r.row, field: 'reEnroll', level: 'error', message: attempt.reasons[0]?.message ?? 'The returning student was not re-enrolled' });
        }
      }

      // ── Phase 3: persist Student rows + (optional) Enrollment in batches ──
      const BATCH_SIZE = 10;
      for (let i = 0; i < toImport.length; i += BATCH_SIZE) {
        const batch = toImport.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(
          batch.map((t) => this.createStudent(t.dto!, context, schoolCache)),
        );
        for (let j = 0; j < results.length; j++) {
          const result = results[j];
          if (result.status !== 'fulfilled') {
            failed++;
            findings.push({
              row: batch[j].row,
              field: 'create',
              level: 'error',
              message: (result as PromiseRejectedResult).reason?.message || 'createStudent failed',
            });
            continue;
          }
          studentsCreated++;

          // ── Phase 3b: Enrollment (only if asked + AY validated) ──
          if (preValidatedYear) {
            try {
              await this.enrollmentService.createEnrollmentForImport({
                studentId: result.value.studentId,
                studentName: `${result.value.firstName} ${result.value.lastName}`.trim(),
                schoolId,
                gradeLevel: result.value.currentGradeLevel,
                year: preValidatedYear,
                sharedClient,
                context,
              });
              studentsEnrolled++;
            } catch (enrollErr) {
              // Student is created, enrollment failed — partial success.
              // Findings level=warn so the UI shows it as recoverable; the
              // operator can manually enroll the row from the student
              // detail page.
              findings.push({
                row: batch[j].row,
                field: 'enrollment',
                level: 'warn',
                message: `Student created but enrollment failed: ${(enrollErr as Error).message}`,
              });
            }
          }
        }
      }

      const durationMs = Date.now() - startMs;
      await this.iemisImportJobsService.markCompleted(
        jobId,
        {
          studentsCreated,
          studentsEnrolled,
          failed,
          skipped: duplicates.length + heldRows,
          findings,
          duplicates,
          durationMs,
        },
        jobCtx,
      );
    } catch (err) {
      const durationMs = Date.now() - startMs;
      const errMessage = (err as Error)?.message ?? 'Unknown error';
      await this.iemisImportJobsService
        .markFailed(
          jobId,
          errMessage,
          {
            studentsCreated,
            studentsEnrolled,
            failed,
            skipped: duplicates.length + heldRows,
            findings,
            duplicates,
            durationMs,
          },
          jobCtx,
        )
        .catch((markErr) => {
          this.logger.error(
            `markFailed itself failed for jobId=${jobId} — original error: ${errMessage} — markFailed error: ${(markErr as Error).message}`,
          );
        });
    }
  }

  /**
   * Link a guardian record to a user account (portal access).
   *
   * Finds the guardian by guardianId (or email fallback) and sets
   * guardian.userId and guardian.hasPortalAccess = true.
   */
  async linkGuardianToUser(
    studentId: string,
    userId: string,
    guardianId: string | undefined,
    guardianEmail: string,
    context: RequestContext,
    /** Set for the operator route (CORE-3.B02): the school the request was authorised for. */
    guardSchoolId?: string,
  ): Promise<void> {
    // The list is written whole. If the record moved after the read, read it again and set this one link on what is there now.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.linkGuardianOnce(studentId, userId, guardianId, guardianEmail, context, guardSchoolId);
      } catch (error) {
        const moved = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed';
        if (!moved) throw error;
        if (attempt === 3) {
          throw new ConflictException({ code: 'STUDENT_CHANGED', message: 'The student record changed meanwhile; read it again and retry', meta: { studentId } });
        }
      }
    }
  }

  private async linkGuardianOnce(
    studentId: string,
    userId: string,
    guardianId: string | undefined,
    guardianEmail: string,
    context: RequestContext,
    guardSchoolId?: string,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const student = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
    );

    if (!student) {
      throw new NotFoundException(`Student ${studentId} not found`);
    }

    // The operator route used to link any student of any school, to any user id
    // at all — including one from another tenant or none (XM-01, GP-11).
    if (guardSchoolId !== undefined) {
      if (context.role !== 'TenantAdmin' && student.primarySchoolId !== guardSchoolId) {
        throw new ForbiddenException({ code: 'STUDENT_OTHER_SCHOOL', message: 'This student belongs to another school' });
      }
      if (!(await this.identityClient.userExistsInTenant(userId, context))) {
        throw new BadRequestException({ code: 'UNKNOWN_USER', message: 'The user does not exist in this tenant' });
      }
    }

    if (student.portalUserId === userId) {
      throw new ConflictException({ code: 'EMAIL_IS_STUDENT_LOGIN', message: 'This email is a student\'s login. Use the guardian\'s own email.' });
    }
    await refuseStudentLoginEmails(this.identityClient, student.primarySchoolId, [guardianEmail], context);

    const guardians = student.guardians || [];
    let targetIdx = -1;

    if (guardianId) {
      targetIdx = guardians.findIndex(g => g.guardianId === guardianId);
    }
    if (targetIdx === -1) {
      targetIdx = guardians.findIndex(
        g => g.email?.toLowerCase() === guardianEmail.toLowerCase(),
      );
    }

    if (targetIdx === -1) {
      // Must throw, not return. The caller has already created a portal account in Identity by the
      // time this runs, so reporting success here strands that account with nothing referencing it.
      throw new NotFoundException(
        `No guardian on student ${studentId} matches guardianId=${guardianId ?? '[none]'} or the supplied email`,
      );
    }

    if ((await loadContactBlock(this.dynamoDBClient, context.tenantId)).person({ ...guardians[targetIdx], userId })) {
      throw new ConflictException({ code: CONTACT_RESTRICTED, message: 'This person is marked "no contact", so no login is given' });
    }

    // CORE-5.B03 — the guardian's userId and the link row land together or not
    // at all; a link a stale user held is dropped unless another guardian of
    // this student still names that user.
    const { items, staleUserId, guardians: linkedGuardians } = guardianLinkTransaction({
      table: this.dynamoDBClient.getTableName(),
      tenantId: context.tenantId,
      student,
      guardianIndex: targetIdx,
      userId,
      linkedBy: context.userId,
      now: new Date().toISOString(),
      expectVersion: student.version,
    });
    items.push(...(await associationPortalItems(this.dynamoDBClient, client, this.dynamoDBClient.getTableName(), context.tenantId, studentId, student.guardians, linkedGuardians, context.userId, new Date().toISOString())));
    const unlinked = staleUserId ? this.unlinkedItems(context.tenantId, student.primarySchoolId, studentId, [staleUserId]) : [];
    // The Parent grant for this child lands with the link (identity, via the outbox).
    const grant = (await academicFlagOn('acadGuardianLinkGrant', context.tenantId))
      ? [guardianGrantItem(context.tenantId, userId, studentId, student.primarySchoolId)]
      : [];
    const outboxItems = [...unlinked, ...grant];
    await this.dynamoDBClient.transactWrite(client, [...items, ...outboxItems.map((item) => this.outbox.transactPut(item))]);
    await Promise.all(outboxItems.map((item) => this.outbox.dispatch(item)));
    this.dataScopeService.invalidateScope(userId, student.primarySchoolId);
    if (staleUserId) this.dataScopeService.invalidateScope(staleUserId, student.primarySchoolId);

    this.logger.log(
      `Guardian linked to user: student=${studentId}, guardian=${guardians[targetIdx].guardianId}, userId=${userId}`,
    );
  }

  /**
   * Provision portal accounts for guardians.
   *
   * For each guardian with hasPortalAccess=true and a valid email, creates a
   * parent user account in the Identity service and links the userId back to
   * the guardian record.
   *
   * Graceful degradation: errors are logged but never propagated — student
   * creation must succeed even if portal provisioning fails.
   */
  private async provisionPortalAccounts(
    studentId: string,
    schoolId: string,
    guardians: Guardian[],
    context: RequestContext,
  ): Promise<void> {
    const invitable = await this.openToInvite(guardians, context.tenantId).catch((err: unknown) => {
      this.logger.error(`portal provisioning: "no contact" could not be checked, no guardian invited (${err instanceof Error ? err.message : String(err)})`);
      return [] as Guardian[];
    });
    for (const guardian of invitable) {
      if (!guardian.portalIntent || !guardian.email) {
        continue;
      }

      try {
        const parentAccount = await this.identityClient.createParentAccount(
          {
            email: guardian.email,
            firstName: guardian.firstName,
            lastName: guardian.lastName,
            phone: guardian.phone,
            schoolId,
            studentId,
            guardianId: guardian.guardianId,
          },
          {
            tenantId: context.tenantId,
            userId: context.userId,
            jwtToken: context.jwtToken,
          },
        );

        if (parentAccount) {
          // Link the created userId back to the guardian record
          await this.linkGuardianToUser(
            studentId,
            parentAccount.userId,
            guardian.guardianId,
            guardian.email,
            context,
          );
          this.logger.log(
            `Portal account provisioned for guardian ${guardian.guardianId} (${maskEmail(guardian.email)}) → userId=${parentAccount.userId}`,
          );
        }
      } catch (error: any) {
        this.logger.error(
          `Failed to provision portal account for guardian ${guardian.guardianId} (${maskEmail(guardian.email)}): ${error.message}`,
        );
      }
    }
  }

  /**
   * CORE-11.B06 (GP-10, POL-06) — create the student's portal login on
   * request: for the given email, or the student's contact email. One login
   * per student: a student who has one, or a race that set one first, is 409.
   */
  async createStudentLogin(studentId: string, dto: CreateStudentLoginDto, context: RequestContext): Promise<StudentLoginResultDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) throw new NotFoundException('Student not found');
    if (student.portalUserId) throw new ConflictException({ code: 'STUDENT_LOGIN_EXISTS', message: 'This student already has a login' });
    const email = dto.email ?? student.email;
    if (!email) throw new BadRequestException({ code: 'STUDENT_EMAIL_REQUIRED', message: 'Give an email for the login; the student has no contact email' });

    const account = await this.identityClient.createStudentAccount(
      { email, firstName: student.firstName, lastName: student.lastName, schoolId: student.primarySchoolId, studentId },
      { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken },
    );
    if (!account) throw new ConflictException({ code: 'STUDENT_ACCOUNT_CONFLICT', message: 'This email is already used by another account. Use an email only this student uses.' });
    try {
      await this.dynamoDBClient.updateItem(
        client, context.tenantId, EntityKeyBuilder.student(studentId),
        'SET portalUserId = :portalUserId, updatedAt = :updatedAt, updatedBy = :updatedBy',
        { ':portalUserId': account.userId, ':updatedAt': new Date().toISOString(), ':updatedBy': context.userId },
        'attribute_exists(entityKey) AND attribute_not_exists(portalUserId)',
      );
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'STUDENT_LOGIN_EXISTS', message: 'This student already has a login' });
      }
      throw err;
    }
    this.logger.log({ action: 'student.login_created', studentId });
    return { studentId, loginStatus: 'invited' };
  }

  /**
   * CORE-5.B11 (GP-01 remediation) — repair one guardian's portal link from
   * the guardian's email (5.B10 lookup), on the operator's token:
   *   - the guardian already names the account with that email → no change
   *     (the link row is written if it was missing);
   *   - an account exists → it is reused (identity adds the guardian grant
   *     idempotently) and linked, replacing a stale userId;
   *   - no account → provisioning is queued and the guardian reads
   *     `missing` until the worker (5.B08) creates and invites it (inline on
   *     the operator's token only when the job context cannot be signed).
   * A refusal is recorded on the guardian as `failed` with its code. Every
   * write is conditioned on the student version read, so repeating the call
   * is safe.
   *
   * CORE-5.B13 (POL-08) — a caller who is not TenantAdmin always provisions
   * through the queue: the worker runs it on the signed job context, where a
   * Principal of the school is allowed, instead of identity's TenantAdmin-only
   * HTTP route.
   */
  async repairGuardianLink(studentId: string, guardianId: string, context: RequestContext): Promise<GuardianLinkResultDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true);
    if (!student) throw new NotFoundException('Student not found');
    const index = student.guardians?.findIndex((g) => g.guardianId === guardianId) ?? -1;
    if (index < 0) throw new NotFoundException({ code: 'GUARDIAN_NOT_FOUND', message: 'No guardian with this id on the student' });
    const guardian = student.guardians![index];
    const schoolId = student.primarySchoolId;
    const http = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const email = guardian.email?.trim().toLowerCase();
    if (!email) return this.recordLinkFailure(client, context, student, index, 'NO_EMAIL');
    if ((await loadContactBlock(this.dynamoDBClient, context.tenantId)).person(guardian)) {
      return this.recordLinkFailure(client, context, student, index, CONTACT_RESTRICTED);
    }

    const found = await this.identityClient.lookupSchoolUser(schoolId, email, http);
    if (found && guardian.userId === found.userId) {
      const link = createGuardianLink(context.tenantId, { userId: found.userId, studentId, guardianId, schoolId }, context.userId);
      await this.dynamoDBClient.putItem(client, link, 'attribute_not_exists(entityKey)').catch((err: { name?: string }) => {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
      });
      this.logger.log({ action: 'guardian.repair_link', outcome: 'already-linked', studentId });
      return { guardianId, linkStatus: guardianLinkFields(guardian).linkStatus ?? 'linked', reused: true };
    }
    if (found && ['inactive', 'suspended', 'locked'].includes(found.accountStatus)) {
      return this.recordLinkFailure(client, context, student, index, 'ACCOUNT_DISABLED');
    }

    if (context.role !== 'TenantAdmin' || !found) {
      const queued = await this.guardianProvisioning(studentId, schoolId, [{ ...guardian, userId: undefined, portalIntent: true }], context);
      if (queued?.length) {
        const guardians = [...student.guardians!];
        const pending: Guardian = { ...guardian, hasPortalAccess: false, portalIntent: true };
        delete pending.userId;
        delete pending.linkStatus;
        delete pending.linkFailureCode;
        guardians[index] = pending;
        const table = this.dynamoDBClient.getTableName();
        const staleLink = guardian.userId && !student.guardians!.some((g, i) => i !== index && g.userId === guardian.userId) ? guardian.userId : undefined;
        const outboxItems = [...queued, ...(staleLink ? this.unlinkedItems(context.tenantId, schoolId, studentId, [staleLink]) : [])];
        const loginClears = await contactLoginClears(this.dynamoDBClient, client, table, context.tenantId, studentId, guardian.userId ? [guardian] : [], new Date().toISOString());
        await this.dynamoDBClient.transactWrite(client, [
          {
            Update: {
              TableName: table,
              Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
              UpdateExpression: 'SET guardians = :guardians, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
              ConditionExpression: 'attribute_exists(entityKey) AND #version = :v',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':guardians': guardians, ':now': new Date().toISOString(), ':by': context.userId, ':zero': 0, ':inc': 1, ':v': student.version },
            },
          },
          ...(staleLink
            ? [{ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.guardianLink(staleLink, studentId) } } }]
            : []),
          ...outboxItems.map((item) => this.outbox.transactPut(item)),
          ...loginClears,
          ...(await associationPortalItems(this.dynamoDBClient, client, table, context.tenantId, studentId, student.guardians, guardians, context.userId, new Date().toISOString())),
        ]);
        await Promise.all(outboxItems.map((item) => this.outbox.dispatch(item)));
        if (guardian.userId) this.dataScopeService.invalidateScope(guardian.userId, schoolId);
        this.logger.log({ action: 'guardian.repair_link', outcome: 'queued', studentId });
        return { guardianId, linkStatus: 'missing' };
      }
    }

    let account: Awaited<ReturnType<IdentityClientService['createParentAccount']>>;
    try {
      account = await this.identityClient.createParentAccount(
        { email, firstName: guardian.firstName, lastName: guardian.lastName, phone: guardian.phone, schoolId, studentId, guardianId },
        http,
      );
    } catch (err: unknown) {
      const e = err as { response?: { status?: number; data?: { code?: string } } };
      const status = e.response?.status;
      if (status && status < 500) return this.recordLinkFailure(client, context, student, index, e.response?.data?.code ?? `HTTP_${status}`);
      throw new ServiceUnavailableException('The portal account could not be created; try again');
    }
    if (!account) return this.recordLinkFailure(client, context, student, index, 'HTTP_409');

    const linkStatus = account.reused ? 'linked' : 'invited';
    const { items, staleUserId, guardians: linkedGuardians } = guardianLinkTransaction({
      table: this.dynamoDBClient.getTableName(),
      tenantId: context.tenantId,
      student,
      guardianIndex: index,
      userId: account.userId,
      linkedBy: context.userId,
      now: new Date().toISOString(),
      guardianFields: { linkStatus, linkFailureCode: undefined },
      expectVersion: student.version,
    });
    items.push(...(await associationPortalItems(this.dynamoDBClient, client, this.dynamoDBClient.getTableName(), context.tenantId, studentId, student.guardians, linkedGuardians, context.userId, new Date().toISOString())));
    const unlinked = staleUserId ? this.unlinkedItems(context.tenantId, schoolId, studentId, [staleUserId]) : [];
    await this.dynamoDBClient.transactWrite(client, [...items, ...unlinked.map((item) => this.outbox.transactPut(item))]);
    await Promise.all(unlinked.map((item) => this.outbox.dispatch(item)));
    this.dataScopeService.invalidateScope(account.userId, schoolId);
    if (staleUserId) this.dataScopeService.invalidateScope(staleUserId, schoolId);
    this.logger.log({ action: 'guardian.repair_link', outcome: linkStatus, replacedStale: !!staleUserId, studentId });
    return { guardianId, linkStatus, reused: account.reused === true };
  }

  private async recordLinkFailure(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    student: Student,
    index: number,
    code: string,
  ): Promise<GuardianLinkResultDto> {
    recordIamFailure('GuardianLinkFailed', 'academics', { code });
    const guardians = [...student.guardians!];
    guardians[index] = { ...guardians[index], linkStatus: 'failed', linkFailureCode: code };
    const table = this.dynamoDBClient.getTableName();
    const at = new Date().toISOString();
    const key = EntityKeyBuilder.student(student.studentId);
    const update = 'SET guardians = :guardians, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc';
    const values = { ':guardians': guardians, ':now': at, ':by': context.userId, ':zero': 0, ':inc': 1, ':v': student.version };
    const condition = 'attribute_exists(entityKey) AND #version = :v';
    const names = { '#version': 'version' };
    const links = await associationPortalItems(this.dynamoDBClient, client, table, context.tenantId, student.studentId, student.guardians, guardians, context.userId, at);
    if (links.length) {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: key },
            UpdateExpression: update,
            ExpressionAttributeValues: values,
            ExpressionAttributeNames: names,
            ConditionExpression: condition,
          },
        },
        ...links,
      ]);
    } else {
      await this.dynamoDBClient.updateItem(client, context.tenantId, key, update, values, condition, names);
    }
    this.logger.warn({ action: 'guardian.repair_link', outcome: 'failed', code, studentId: student.studentId });
    const linked = !!guardians[index].userId;
    return { guardianId: guardians[index].guardianId, linkStatus: linked ? guardianLinkFields(guardians[index]).linkStatus ?? 'linked' : 'failed', linkFailureCode: code };
  }

  /**
   * Convert Student entity to response DTO using mapper
   */
  private async toStudentResponse(student: Student, context: RequestContext, schoolId = student.primarySchoolId): Promise<StudentResponseDto> {
    const scope = await this.callerScope(context, schoolId);
    const portal = scope?.type === 'student';
    return this.withMarkElsewhere(this.recordView(studentEntityToDto(student), student, context, { recordScope: scope, scopeRole: scope?.role, portal }), student, context, portal, scope?.role);
  }

  /**
   * For staff, `contactRestrictedElsewhere` on a guardian entry that is not marked itself but whose person (or number)
   * is marked "no contact" on another entry. Read-only: the write schema drops it, so a save copies no mark.
   * Only the roles that keep the record get a marked person's contact details.
   */
  private async withMarkElsewhere<T extends { guardians?: Array<{ guardianId?: string }> }>(view: T, student: Student, context: RequestContext, portal: boolean, scopeRole?: string): Promise<T> {
    const keeps = !portal && this.keepsNoContactDetails(scopeRole, context);
    if (!view.guardians?.length && (keeps || !('emergencyContacts' in view))) return view;
    const block = await this.noContactBlock(student, context);
    // A family reader is told nothing: a person marked on another child is cut like one marked on this record.
    if (portal) {
      const cut = (student.guardians ?? []).map((g) => g.userId !== context.userId && !!block?.person(g));
      return withoutContactDetails(view, student, cut, block?.number);
    }
    const elsewhere = new Set((student.guardians ?? []).filter((g) => !g.contactRestricted && block?.person(g)).map((g) => g.guardianId));
    const marked = elsewhere.size && view.guardians
      ? { ...view, guardians: view.guardians.map((g) => (elsewhere.has(g.guardianId!) ? { ...g, contactRestrictedElsewhere: true } : g)) }
      : view;
    if (keeps) return marked;
    const hidden = (student.guardians ?? []).map((g) => g.userId !== context.userId && (!!g.contactRestricted || elsewhere.has(g.guardianId)));
    return withoutContactDetails(marked, student, hidden, block?.number);
  }

  /** A warning on top of the record: the record still opens, cut by its own marks, when the tenant-wide read fails. */
  private noContactBlock(student: Student, context: RequestContext): Promise<ContactBlock | undefined> {
    return loadContactBlock(this.dynamoDBClient, context.tenantId).catch((error: Error) => {
      this.logger.warn({ action: 'guardian.mark_elsewhere_unread', studentId: student.studentId, error: error.name });
      return undefined;
    });
  }

  private keepsNoContactDetails(scopeRole: string | undefined, context: RequestContext): boolean {
    const { role, fullContact } = this.staffReader(scopeRole, context);
    // No role is the fail-open school scope, which reads the record in full (see `staffReader`).
    return role ? NO_CONTACT_KEEPERS.has(role) : fullContact;
  }

  /** A writer who was not given a marked person's details saves without them: the stored ones stay. */
  private async keepUnseenContacts(updates: Partial<Student>, student: Student, context: RequestContext): Promise<void> {
    if (!updates.guardians && !updates.emergencyContacts) return;
    const scope = await this.callerScope(context, student.primarySchoolId);
    // A role that cannot be looked up is not taken for a keeper's: keeping the stored details is the safe side.
    if (context.role === 'TenantAdmin' || (scope && this.keepsNoContactDetails(scope.role, context))) {
      return;
    }
    const block = await this.noContactBlock(student, context);
    const hidden = (student.guardians ?? []).filter((g) => g.userId !== context.userId && (g.contactRestricted || block?.person(g)));
    updates.guardians &&= updates.guardians.map((g) => {
      const stored = hidden.find((h) => h.guardianId === g.guardianId);
      if (!stored) return g;
      const unseen = RESTRICTED_CONTACT_FIELDS.filter((field) => g[field] === undefined && stored[field] !== undefined);
      return { ...g, ...Object.fromEntries(unseen.map((field) => [field, stored[field]])) };
    });
    if (!updates.emergencyContacts) return;
    const all = student.emergencyContacts ?? (student.emergencyContact ? [student.emergencyContact] : []);
    const shown = withoutContactDetails({ emergencyContacts: all }, { guardians: hidden }, hidden.map(() => true), block?.number).emergencyContacts;
    const sent = new Set(updates.emergencyContacts.map((c) => c.name));
    updates.emergencyContacts = [...updates.emergencyContacts, ...all.filter((c) => !shown.includes(c) && !sent.has(c.name))];
  }

  /** A scope that cannot be resolved reads as no role: a reply after a write must not fail on it. */
  private async callerScope(context: RequestContext, schoolId: string | undefined): Promise<DataScope | undefined> {
    if (!schoolId) return undefined;
    try {
      return await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    } catch {
      return undefined;
    }
  }

  private async withheldFromWriter(student: Student, context: RequestContext): Promise<string[]> {
    const scope = await this.callerScope(context, student.primarySchoolId);
    return this.withheldFields(student, context, { recordScope: scope, scopeRole: scope?.role, portal: scope?.type === 'student' });
  }

  private withheldFields(student: Student, context: RequestContext, reader: RecordReader): string[] {
    const readable = readableRecordFields(student, context.userId, context.role, reader.recordScope);
    const hidden: string[] = RECORD_FIELDS.filter((field) => !readable.has(field));
    return [...hidden, ...(reader.portal ? ['belowPovertyLine'] : staffWithheldFields(this.staffReader(reader.scopeRole, context)))];
  }

  /** The record as this caller receives it, naming what was left out so that no page reads "not shown" as "not set". */
  private recordView<T extends StudentResponseDto>(dto: T, student: Student, context: RequestContext, reader: RecordReader): T {
    const view = reader.portal ? forPortalReader(dto, student, context.userId, reader.scopeRole) : forStaffReader(dto, this.staffReader(reader.scopeRole, context));
    const withheld = this.withheldFields(student, context, reader);
    return { ...withoutFields(view, withheld), withheldFields: withheldNames(withheld) };
  }

  /** With no school to scope by, only a tenant admin gets this far. Every resolved scope names its role, bar a fail-open school scope. */
  private staffReader(scopeRole: string | undefined, context: RequestContext) {
    return { role: context.role === 'TenantAdmin' ? context.role : scopeRole, fullContact: !scopeRole || seesFullContact(scopeRole, context.role) };
  }

  /**
   * Convert to the slim list-item DTO (no guardian PII) for the LIST endpoint.
   */
  private toStudentListItem(student: Student, scopeRole: string | undefined, phoneView?: GuardianPhoneView, block?: ContactBlock): StudentListItemDto {
    const item = studentListItemForRole(student, scopeRole);
    return phoneView ? { ...item, ...primaryGuardianPhone(student, phoneView === 'full', block) } : item;
  }
}

/** #1625 — the audit row of a guardian write's Contact rows: ids and changed field names, never values. */
function contactsEvent(student: Pick<Student, 'studentId' | 'primarySchoolId'>, guardians: Guardian[], fields: string[] = []): AcademicAuditEvent {
  return {
    schoolId: student.primarySchoolId,
    action: 'STUDENT_CONTACTS_SYNCED',
    target: { type: 'Student', id: student.studentId },
    after: { contactIds: guardians.map((g) => g.contactId).filter(Boolean), ...(fields.length && { fields }) },
  };
}
