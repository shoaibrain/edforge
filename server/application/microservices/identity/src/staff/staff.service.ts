/**
 * Staff Service - Identity Service
 * 
 * Manages staff members with Ed-Fi aligned data model.
 * Supports CRUD operations, school assignments, and search.
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { localIsoDate } from '@app/common-utils';
import { SamePersonRefusal, samePersonPreview, withSamePersonCheck } from '../common/services/same-person-check';
import type { StaffImportDto, StaffImportResultDto } from '@aibrains/shared-types';
import { classifyStaffRows, staffImportResult } from './staff-import';
import type { SamePersonCandidateDto } from '@aibrains/shared-types';
import type { WorkspaceSettings } from '../common/entities/workspace-settings.entity';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { forEachQueryPage } from '../common/services/query-pages';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { IdentityAnalyticsEventsService } from '../common/services/identity-analytics-events.service';
import { StaffEmploymentHistoryService } from './staff-employment-history.service';
import { StaffAssignmentService } from './staff-assignment.service';
import { photoSnapshotCondition, reconcilePhotoForLink, versionCondition } from '../profile-photos/photo-link-policy';
import { joinSnapshot, rolesBeforeJoin, staffLoginLinkedRow } from './staff-login-link';
import { RoleSyncService } from '../roles/role-sync.service';
import {
  clampLimit, decodeKey, DynamoKey, encodeKey, normaliseEmail, versionConflictOr, VERSION_CONFLICT, versionGuard, versionGuardIfOn, withGuard,
  QUERY_PAGE_SIZE, queryMatches, TABLE_KEY_NAMES, tableItemKey, normalizeSearch, searchTerm,
} from '@app/common-utils';
import {
  Staff,
  StaffRole,
  createStaffEntity,
  StaffKeyBuilder,
} from '../common/entities/staff.entity';
import { Department } from '../common/entities/department.entity';
import { emailInUse } from '../common/errors/email-in-use';
import { emailIsStudentLogin, isStudentOnlyLogin } from '../common/services/student-login';
import type { User } from '../common/entities/user.entity';
import { embeddedAssignment, type StaffAssignment } from '../common/entities/staff-assignment.entity';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import type {
  CreateStaffDto,
  UpdateStaffDto,
  StaffResponseDto,
  StaffDirectoryItemDto,
  StaffFilterDto,
} from '@aibrains/shared-types';
import { photoFieldsOf } from '../profile-photos/photo-url';

/**
 * Pure entity→DTO mapper. Extracted as a module-level function (rather than
 * a private method) so the round-trip contract can be regression-tested
 * without standing up the full StaffService DI graph. Critically, every
 * field declared on the `Staff` entity that is surfaced via `StaffResponseDto`
 * MUST be copied here — forgetting a field silently strips it from every
 * response body (the exact 2026-04-24 bug we hit on `studentEntityToDto`).
 */
export function staffEntityToDto(staff: Staff): StaffResponseDto {
  const primaryAssignment = staff.schoolAssignments?.find((a) => a.isPrimary);
  return {
    staffId: staff.staffId,
    version: staff.version,
    staffUniqueId: staff.staffUniqueId,
    tenantId: staff.tenantId,
    userId: staff.userId,
    firstName: staff.firstName,
    lastSurname: staff.lastSurname,
    middleName: staff.middleName,
    ...(staff.preferredName && { preferredName: staff.preferredName }),
    generationCodeSuffix: staff.generationCodeSuffix,
    birthDate: staff.birthDate,
    gender: staff.gender,
    email: staff.email,
    phone: staff.phone,
    addresses: staff.addresses,
    ...(staff.emergencyContacts && { emergencyContacts: staff.emergencyContacts }),
    primarySchoolId: staff.primarySchoolId,
    primarySchoolName: primaryAssignment?.schoolName,
    schoolAssignments: staff.schoolAssignments,
    role: staff.role,
    employmentType: staff.employmentType,
    employmentStatus: staff.employmentStatus,
    hireDate: staff.hireDate,
    terminationDate: staff.terminationDate,
    ...(staff.archivedAt && { archivedAt: staff.archivedAt }),
    departmentId: staff.departmentId,
    departmentName: staff.departmentName,
    title: staff.title,
    ...(staff.academicSubjects?.length && { academicSubjects: staff.academicSubjects }),
    highlyQualifiedTeacher: staff.highlyQualifiedTeacher,
    yearsOfPriorTeachingExperience: staff.yearsOfPriorTeachingExperience,
    status: staff.status,
    hispanicLatinoEthnicity: staff.hispanicLatinoEthnicity,
    // ── IEMIS / CEHRD Flash-II Staff register (Sprint 4 S4.1) ──
    emisStaffId: staff.emisStaffId,
    nationality: staff.nationality,
    maritalStatus: staff.maritalStatus,
    appointmentType: staff.appointmentType,
    appointmentDate: staff.appointmentDate,
    ...photoFieldsOf({ kind: 'staff', id: staff.staffId }, staff),
    createdAt: staff.createdAt,
    updatedAt: staff.updatedAt,
  };
}

/**
 * Directory projection of a staff record (CORE-2.B06, POL-03): work identity
 * only, for staff who may not read a colleague's HR record. Built field by
 * field so a field added to the full DTO is never leaked by default.
 */
export function staffDtoToDirectoryItem(staff: StaffResponseDto): StaffDirectoryItemDto {
  return {
    staffId: staff.staffId,
    userId: staff.userId,
    firstName: staff.firstName,
    lastSurname: staff.lastSurname,
    middleName: staff.middleName,
    email: staff.email,
    primarySchoolId: staff.primarySchoolId,
    primarySchoolName: staff.primarySchoolName,
    schoolAssignments: staff.schoolAssignments,
    role: staff.role,
    departmentId: staff.departmentId,
    departmentName: staff.departmentName,
    title: staff.title,
    ...(staff.preferredName && { preferredName: staff.preferredName }),
    ...(staff.academicSubjects && { academicSubjects: staff.academicSubjects }),
    status: staff.status,
    ...(staff.photoVersion && { photoVersion: staff.photoVersion, photoUrl: staff.photoUrl }),
    projection: 'directory',
  };
}

@Injectable()
export class StaffService {
  private readonly logger = new Logger(StaffService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: IdentityEventsService,
    private readonly employmentHistoryService: StaffEmploymentHistoryService,
    private readonly staffAssignmentService: StaffAssignmentService,
    private readonly roleSyncService: RoleSyncService,
    private readonly analytics: IdentityAnalyticsEventsService,
  ) {}

  // ============================================
  // Create Staff
  // ============================================

  async createStaff(
    createDto: CreateStaffDto,
    context: RequestContext,
    /** The caller has put the same-person question for this human already. */
    options: { samePersonAsked?: boolean } = {},
  ): Promise<StaffResponseDto> {
    const create = () => this.writeStaff(createDto, context);
    if (options.samePersonAsked) return create();
    return withSamePersonCheck(this.dynamoDBClient, context, {
      subject: staffFacts(createDto),
      differentFrom: createDto.samePerson?.differentFrom,
      sameAs: createDto.userId,
    }, create, (staff) => staff.staffId);
  }

  private async writeStaff(createDto: CreateStaffDto, context: RequestContext): Promise<StaffResponseDto> {
    const now = new Date().toISOString();
    const staffId = uuid();

    // Validate required school assignment
    if (!createDto.primarySchoolId) {
      throw new BadRequestException('primarySchoolId is required — staff must be assigned to a school');
    }

    // Validate role
    const VALID_ROLES = ['teacher', 'principal', 'vice_principal', 'counselor', 'librarian', 'nurse', 'admin_staff', 'support_staff', 'it_staff', 'transport_crew', 'substitute', 'contractor'];
    if (!createDto.role || !VALID_ROLES.includes(createDto.role)) {
      throw new BadRequestException(`Invalid role: ${createDto.role}. Must be one of: ${VALID_ROLES.join(', ')}`);
    }

    // Check for duplicate email
    await this.checkEmailNotExists(createDto.email, context);

    // Check for duplicate staffUniqueId within tenant
    await this.checkStaffUniqueIdNotExists(createDto.staffUniqueId, context);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const linkedUser = createDto.userId ? await this.assertLinkableUser(client, createDto.userId, context) : undefined;

    // Resolve department if provided
    let departmentName: string | undefined;
    if (createDto.departmentId) {
      departmentName = await this.resolveDepartment(
        createDto.primarySchoolId,
        createDto.departmentId,
        context,
      );
    }

    // #1592 P1 — the primary STAFF_ASSIGNMENT row commits with the Staff row
    // in one transaction: a 201 always has its Assignments tab, and a failed
    // write leaves neither row.
    const { assignment, items: assignmentWrites } = await this.staffAssignmentService.primaryAssignmentWrites(
      client,
      { staffId, firstName: createDto.firstName, lastSurname: createDto.lastSurname },
      {
        schoolId: createDto.primarySchoolId,
        role: createDto.role as StaffRole,
        departmentId: createDto.departmentId,
        departmentName,
        beginDate: createDto.hireDate,
        positionTitle: createDto.title,
        fullTimeEquivalency: 1.0,
      },
      context,
    );

    const staffCandidate = createStaffEntity(
      context.tenantId,
      staffId,
      {
        userId: createDto.userId,
        staffUniqueId: createDto.staffUniqueId,
        firstName: createDto.firstName,
        lastSurname: createDto.lastSurname,
        middleName: createDto.middleName,
        preferredName: createDto.preferredName,
        generationCodeSuffix: createDto.generationCodeSuffix,
        maidenName: createDto.maidenName,
        birthDate: createDto.birthDate,
        gender: createDto.gender as any,
        hispanicLatinoEthnicity: createDto.hispanicLatinoEthnicity,
        highlyQualifiedTeacher: createDto.highlyQualifiedTeacher,
        yearsOfPriorTeachingExperience: createDto.yearsOfPriorTeachingExperience,
        yearsOfPriorProfessionalExperience: createDto.yearsOfPriorProfessionalExperience,
        email: createDto.email,
        phone: createDto.phone,
        addresses: createDto.addresses as any,
        telephones: createDto.telephones as any,
        primarySchoolId: createDto.primarySchoolId,
        schoolAssignments: [embeddedAssignment(assignment)],
        role: createDto.role as StaffRole,
        employmentType: createDto.employmentType as any,
        employmentStatus: 'active',
        hireDate: createDto.hireDate,
        departmentId: createDto.departmentId,
        departmentName,
        title: createDto.title,
        academicSubjects: createDto.academicSubjects,
        emergencyContacts: createDto.emergencyContacts as any,
        status: 'active',
        // ── IEMIS / CEHRD Flash-II Staff register (Sprint 4 S4.1) ──
        emisStaffId: createDto.emisStaffId,
        nationality: createDto.nationality,
        maritalStatus: createDto.maritalStatus,
        appointmentType: createDto.appointmentType,
        appointmentDate: createDto.appointmentDate,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );
    const photoSync = linkedUser ? reconcilePhotoForLink(staffCandidate, linkedUser) : { target: 'none' as const };
    const staff: Staff = photoSync.target === 'staff'
      ? { ...staffCandidate, photoKey: photoSync.photoKey, photoVersion: photoSync.photoVersion }
      : staffCandidate;

    await this.putStaffWithPrimary(client, staff, assignmentWrites, linkedUser, context, photoSync.target === 'staff' ? staffCandidate : undefined);

    this.logger.log(`Staff created: ${staffId}`);
    this.staffAssignmentService.announceCreated(assignment, context);

    // If staff has a linked user, sync ABAC role assignment
    if (createDto.userId) {
      await this.roleSyncService.syncRoleAssignment(
        createDto.userId,
        createDto.primarySchoolId,
        createDto.role as StaffRole,
        context,
        staffId,
      ).catch(err => this.logger.error('Failed to sync role assignment on staff creation', err));
    }

    // Publish staff created event (non-blocking)
    this.eventsService.publishEvent({
      eventType: 'StaffCreated',
      timestamp: new Date().toISOString(),
      tenantId: context.tenantId,
      staffId,
      staffUniqueId: createDto.staffUniqueId,
      name: `${staff.firstName} ${staff.lastSurname}`,
      email: staff.email,
      role: staff.role,
      schoolId: staff.primarySchoolId,
    }).catch(err => this.logger.error('Failed to publish StaffCreated event', err));

    // Layer 4.5 — analytics UserCreated for staff-linked users.
    // Staff without a linked user account still emit (userId=staffId) so
    // hiring activity shows up in adoption dashboards.
    this.analytics.emitUserCreated({
      tenantId: context.tenantId,
      userId: createDto.userId || staffId,
      rawRole: staff.role,
      schoolId: staff.primarySchoolId,
      metadata: {
        source: 'staff',
        staffId,
        role: staff.role,
        createdBy: context.userId,
      },
    });

    return this.toStaffResponse(staff);
  }

  // ============================================
  // Get Staff by ID
  // ============================================

  async getStaff(
    staffId: string,
    context: RequestContext
  ): Promise<StaffResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const staff = await this.dynamoDBClient.getItem<Staff>(
      client,
      context.tenantId,
      StaffKeyBuilder.staff(staffId)
    );

    if (!staff) {
      throw new NotFoundException('Staff member not found');
    }

    return this.toStaffResponse(staff);
  }

  // ============================================
  // List Staff by School
  // ============================================

  /**
   * CORE-7.B06 (UX-11) — a school's staff directory: everyone with an active
   * assignment at the school, or the school as primary (so staff whose
   * employment ended stay findable by the employment-status filter), less
   * archived records. Role and department match the assignment at this
   * school where there is one. Sorted by surname, first name and id; the
   * cursor is the last row returned.
   */
  async listStaffBySchool(
    schoolId: string,
    context: RequestContext,
    filter?: StaffFilterDto
  ): Promise<PaginatedResult<StaffResponseDto>> {
    const limit = clampLimit(filter?.limit || 20);
    const term = searchTerm(filter?.search);
    const after = decodeDirectoryCursor(filter?.cursor);
    const rows = (await this.schoolStaff(schoolId, context))
      .filter(({ staff, assignment }) =>
        (!filter?.employmentStatus || staff.employmentStatus === filter.employmentStatus)
        && (!filter?.role || (assignment?.role ?? staff.role) === filter.role)
        && (!filter?.departmentId || (assignment?.departmentId ?? staff.departmentId) === filter.departmentId)
        && (!term || staffMatchesSearch(staff, term)))
      .map(({ staff }) => staff)
      .sort((a, b) => directorySortKey(a).localeCompare(directorySortKey(b)))
      .filter((staff) => !after || directorySortKey(staff) > after);
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    return {
      items: page.map((staff) => this.toStaffResponse(staff)),
      hasMore,
      lastEvaluatedKey: hasMore ? encodeDirectoryCursor(directorySortKey(page[page.length - 1])) : undefined,
    };
  }

  /** Everyone on a school's staff, each with their active assignment there (if any), all pages; archived left out. */
  async schoolStaff(schoolId: string, context: RequestContext): Promise<Array<{ staff: Staff; assignment?: StaffAssignment }>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const schoolPk = StaffKeyBuilder.schoolLookup(context.tenantId, schoolId);
    const readAll = async <T>(sk: string, entityType: string): Promise<T[]> => {
      const out: T[] = [];
      let startKey: DynamoKey | undefined;
      do {
        const page = await this.dynamoDBClient.queryGSI<T>(
          client, 'GSI1', schoolPk, sk, 'begins_with', 'entityType = :entityType', { ':entityType': entityType }, undefined, 500, startKey,
        );
        out.push(...page.items);
        startKey = decodeKey(page.lastEvaluatedKey);
      } while (startKey);
      return out;
    };
    const [primary, assignments] = await Promise.all([
      readAll<Staff>('STAFF#', 'STAFF'),
      readAll<StaffAssignment>('ASSIGN#', 'STAFF_ASSIGNMENT'),
    ]);
    const active = new Map<string, StaffAssignment>();
    for (const a of assignments) if (a.assignmentStatus === 'active' && !active.has(a.staffId)) active.set(a.staffId, a);

    const staff = new Map(primary.map((s) => [s.staffId, s]));
    const missing = [...active.keys()].filter((id) => !staff.has(id));
    for (let i = 0; i < missing.length; i += 100) {
      const keys = missing.slice(i, i + 100).map((id) => ({ tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(id) }));
      for (const s of await this.dynamoDBClient.batchGetItems<Staff>(client, keys)) staff.set(s.staffId, s);
    }
    for (const id of missing.filter((x) => !staff.has(x))) {
      const s = await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(id));
      if (s) staff.set(id, s);
    }
    return [...staff.values()]
      .filter((s) => s.entityType === 'STAFF' && !s.archivedAt)
      .map((s) => ({ staff: s, assignment: active.get(s.staffId) }));
  }

  // ============================================
  // List All Staff (Tenant-wide)
  // ============================================

  async listStaff(
    context: RequestContext,
    filter?: StaffFilterDto,
    keep?: (record: StaffResponseDto) => boolean,
  ): Promise<PaginatedResult<StaffResponseDto>> {
    // CORE-7.B06 (UX-11) — a school filter is the school's directory, not the primary school alone.
    if (filter?.schoolId) return this.listStaffBySchool(filter.schoolId, context, filter);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const limit = filter?.limit || 20;

    const exclusiveStartKey = decodeKey(filter?.cursor, { expected: { tenantId: context.tenantId }, keys: TABLE_KEY_NAMES });

    const filterParts: string[] = ['entityType = :entityType', 'attribute_not_exists(archivedAt)'];
    const expressionValues: Record<string, any> = { ':entityType': 'STAFF' };
    const expressionNames: Record<string, string> = {};

    if (filter?.role) {
      filterParts.push('#role = :role');
      expressionValues[':role'] = filter.role;
      expressionNames['#role'] = 'role';
    }

    if (filter?.employmentStatus) {
      filterParts.push('employmentStatus = :employmentStatus');
      expressionValues[':employmentStatus'] = filter.employmentStatus;
    }

    if (filter?.departmentId) {
      filterParts.push('departmentId = :departmentId');
      expressionValues[':departmentId'] = filter.departmentId;
    }

    const read = (startKey: DynamoKey | undefined, pageSize: number) =>
      this.dynamoDBClient.query<Staff>(
        client,
        context.tenantId,
        'STAFF#',
        filterParts.join(' AND '),
        expressionValues,
        Object.keys(expressionNames).length > 0 ? expressionNames : undefined,
        pageSize,
        startKey,
      );

    return this.searchStaffPage(read, tableItemKey, filter?.search, limit, exclusiveStartKey, keep);
  }

  /**
   * `limit` staff passing the read's filter and matching `search` (when
   * given). DynamoDB's Limit applies before the FilterExpression and this
   * in-memory match, so read on until the page fills and resume after the
   * last row returned.
   */
  private async searchStaffPage(
    read: (startKey: DynamoKey | undefined, pageSize: number) => Promise<PaginatedResult<Staff>>,
    keyOf: (s: Staff) => DynamoKey,
    search: string | undefined,
    limit: number,
    startKey: DynamoKey | undefined,
    keep?: (record: StaffResponseDto) => boolean,
  ): Promise<PaginatedResult<StaffResponseDto>> {
    const term = searchTerm(search);
    const page = await queryMatches<Staff>({
      read: async (key, pageSize) => {
        const result = await read(key, pageSize);
        return { items: result.items, lastEvaluatedKey: decodeKey(result.lastEvaluatedKey) };
      },
      keyOf,
      match: (s) => (!term || staffMatchesSearch(s, term)) && (!keep || keep(this.toStaffResponse(s))),
      limit,
      startKey,
      pageSize: term ? QUERY_PAGE_SIZE : Math.max(clampLimit(limit), UNSEARCHED_READ_PAGE_SIZE),
    });
    return {
      items: page.items.map(s => this.toStaffResponse(s)),
      lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
      hasMore: page.hasMore,
      partial: page.partial,
    };
  }

  // ============================================
  // Update Staff
  // ============================================

  async updateStaff(
    staffId: string,
    updateDto: UpdateStaffDto,
    context: RequestContext
  ): Promise<StaffResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const staff = await this.dynamoDBClient.getItem<Staff>(
      client,
      context.tenantId,
      StaffKeyBuilder.staff(staffId),
      updateDto.expectedVersion !== undefined
    );

    if (!staff) {
      throw new NotFoundException('Staff member not found');
    }
    // A page that says which version it read never writes over a later one.
    if (updateDto.expectedVersion !== undefined && updateDto.expectedVersion !== (staff.version ?? 0)) {
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
    }
    const editable = new Set<string>();
    if (!staff.userId) editable.add('email');
    const hireDateChanged = updateDto.hireDate !== undefined && updateDto.hireDate !== staff.hireDate;
    if (hireDateChanged && (await this.hireDateCorrectable(client, staff, context))) editable.add('hireDate');
    assertNoLockedStaffFields(staff, updateDto, editable);

    // Build update expression
    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};
    const conditions: string[] = [];

    // #1575 (RR-3) — an email with no login behind it is only a contact address,
    // so it is corrected here; the write re-checks that no login was linked since the read.
    const newEmail = normaliseEmail(updateDto.email);
    if (!staff.userId && newEmail && newEmail !== normaliseEmail(staff.email)) {
      await this.assertEmailFree(newEmail, staffId, context);
      updates.push('email = :email', 'gsi2pk = :gsi2pk');
      values[':email'] = newEmail;
      values[':gsi2pk'] = StaffKeyBuilder.emailLookup(newEmail);
      conditions.push('attribute_not_exists(userId)');
    }

    if (editable.has('hireDate')) {
      updates.push('hireDate = :hireDate');
      values[':hireDate'] = updateDto.hireDate;
      conditions.push('attribute_not_exists(terminationDate)');
      if (staff.employmentStatus) {
        conditions.push('employmentStatus = :readEmploymentStatus');
        values[':readEmploymentStatus'] = staff.employmentStatus;
      } else {
        conditions.push('attribute_not_exists(employmentStatus)');
      }
    }

    const simpleFields = [
      'firstName', 'lastSurname', 'middleName', 'generationCodeSuffix',
      'maidenName', 'birthDate', 'gender', 'phone', 'title', 'preferredName', 'academicSubjects',
      'employmentType', 'hispanicLatinoEthnicity', 'highlyQualifiedTeacher',
      'yearsOfPriorTeachingExperience', 'yearsOfPriorProfessionalExperience',
      // ── IEMIS / CEHRD Flash-II Staff register (Sprint 4 S4.1) ──
      'emisStaffId', 'nationality', 'maritalStatus',
      'appointmentType', 'appointmentDate',
    ];

    for (const field of simpleFields) {
      const value = (updateDto as any)[field];
      if (value !== undefined) {
        updates.push(`${field} = :${field}`);
        values[`:${field}`] = value;
      }
    }

    // Resolve departmentId if provided
    if (updateDto.departmentId !== undefined) {
      const deptName = await this.resolveDepartment(
        staff.primarySchoolId,
        updateDto.departmentId,
        context,
      );
      updates.push('departmentId = :departmentId', 'departmentName = :departmentName');
      values[':departmentId'] = updateDto.departmentId;
      values[':departmentName'] = deptName;
    }

    if (updateDto.addresses) {
      updates.push('addresses = :addresses');
      values[':addresses'] = updateDto.addresses;
    }

    if (updateDto.telephones) {
      updates.push('telephones = :telephones');
      values[':telephones'] = updateDto.telephones;
    }

    if (updateDto.emergencyContacts) {
      updates.push('emergencyContacts = :emergencyContacts');
      values[':emergencyContacts'] = updateDto.emergencyContacts;
    }

    if (updates.length === 0) {
      return this.toStaffResponse(staff);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';

    // CORE-13.B02 (DATA-08) — with `versionCheck` on, or a version sent, only over the version read above.
    const guard = updateDto.expectedVersion !== undefined ? versionGuard(staff) : await versionGuardIfOn('identity', staff);
    const updatedStaff = await this.dynamoDBClient.updateItem<Staff>(
      client,
      context.tenantId,
      StaffKeyBuilder.staff(staffId),
      `SET ${updates.join(', ')}`,
      { ...values, ...guard?.values },
      withGuard(conditions.length ? conditions.join(' AND ') : undefined, guard),
      names
    ).catch((err: unknown) => {
      if (!guard && conditions.length && (err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictException({
          code: 'STAFF_CHANGED',
          message: 'This staff member gained a login or an employment change after it was read; reload and try again',
        });
      }
      return versionConflictOr(err, guard);
    });

    this.logger.log(`Staff updated: ${staffId}`);

    // Layer 4.5 — analytics UserUpdated for staff edits.
    this.analytics.emitUserUpdated({
      tenantId: context.tenantId,
      userId: staff.userId || staffId,
      rawRole: staff.role,
      schoolId: staff.primarySchoolId,
      metadata: { source: 'staff', staffId, updatedBy: context.userId },
    });

    return this.toStaffResponse(updatedStaff);
  }

  // ============================================
  // Search Staff
  // ============================================

  async searchStaff(
    searchTerm: string,
    context: RequestContext,
    limit: number = 20,
    keep?: (record: StaffResponseDto) => boolean,
  ): Promise<PaginatedResult<StaffResponseDto>> {
    // For DynamoDB, we do a query with filter
    // In production, consider using OpenSearch/Elasticsearch
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const searchLower = searchTerm.toLowerCase();

    // CORE-13.B01 (DATA-05) — page until one match beyond `limit` is found or
    // the partition ends; a single 100-row page missed staff further in.
    const filtered: Staff[] = [];
    await forEachQueryPage<Staff>(this.dynamoDBClient, client, context.tenantId, 'STAFF#', 'entityType = :entityType', { ':entityType': 'STAFF' }, (items) => {
      filtered.push(...items.filter((s) =>
        [s.firstName, s.lastSurname, s.email, s.staffUniqueId].some((v) => (v ?? '').toLowerCase().includes(searchLower))
        && (!keep || keep(this.toStaffResponse(s)))));
      return filtered.length <= limit;
    });

    const items = filtered.slice(0, limit).map(s => this.toStaffResponse(s));

    return {
      items,
      hasMore: filtered.length > limit,
    };
  }

  // ============================================
  // Get Staff by Email
  // ============================================

  async getStaffByEmail(
    email: string,
    context: RequestContext
  ): Promise<StaffResponseDto | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // GSI2's partition key is EMAIL#<email> — NOT tenant-scoped — and GSI queries
    // bypass the IAM LeadingKeys tenant condition, so a staff email that collides
    // across tenants could otherwise resolve to another tenant's row. Filter by
    // tenantId to keep the lookup tenant-isolated (R2.2). No Limit: DynamoDB applies
    // Limit BEFORE FilterExpression, so a Limit of 1 could read a different tenant's
    // row and then filter it out, returning empty; the EMAIL# partition holds at
    // most one row per tenant, so an unbounded read is cheap and correct.
    const result = await this.dynamoDBClient.queryGSI<Staff>(
      client,
      'GSI2',
      StaffKeyBuilder.emailLookup(email),
      'STAFF#',
      'begins_with',
      'entityType = :entityType AND tenantId = :tenantId',
      { ':entityType': 'STAFF', ':tenantId': context.tenantId },
    );

    if (result.items.length === 0) {
      return null;
    }

    return this.toStaffResponse(result.items[0]);
  }

  // ============================================
  // Helper Methods
  // ============================================

  /**
   * Resolve departmentId to department name. Validates that the department
   * exists and is active for the given school.
   */
  private async resolveDepartment(
    schoolId: string,
    departmentId: string,
    context: RequestContext,
  ): Promise<string> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const department = await this.dynamoDBClient.getItem<Department>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#${departmentId}`,
    );

    if (!department || !department.isActive) {
      throw new NotFoundException(
        `Department ${departmentId} not found or inactive for school ${schoolId}`,
      );
    }

    return department.name;
  }

  /**
   * CORE-7.B03 (DATA-07) — a staff record's `userId` must be a user of this
   * tenant that backs no other staff record (by `USER.staffId`, or a legacy
   * STAFF row that names the user without the back link).
   */
  private async assertLinkableUser(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    userId: string,
    context: RequestContext,
  ): Promise<User> {
    const user = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId), true);
    if (!user) throw new BadRequestException({ code: 'USER_NOT_FOUND', message: 'userId is not a user of this tenant' });
    if (await isStudentOnlyLogin(this.dynamoDBClient, client, context.tenantId, user)) throw emailIsStudentLogin();
    const linked = user.staffId ?? (await this.dynamoDBClient.firstMatch<Staff>(client, context.tenantId, 'STAFF#', {
      filterExpression: 'entityType = :entityType AND userId = :userId',
      expressionAttributeValues: { ':entityType': 'STAFF', ':userId': userId },
    }))?.staffId;
    if (linked) throw new BadRequestException({ code: 'USER_ALREADY_LINKED', message: 'This user already backs another staff record' });
    return user;
  }

  /** The staff record and the user's back link in one write; a user linked meanwhile is the same 400. */
  /**
   * The Staff row, the optional link onto its USER row and the primary
   * STAFF_ASSIGNMENT + marker, as one TransactWriteItems (#1592 P1).
   */
  private async putStaffWithPrimary(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    staff: Staff,
    assignmentWrites: NonNullable<TransactWriteCommandInput['TransactItems']>,
    linkedUser: User | undefined,
    context: RequestContext,
    staffBeforePhoto?: Staff,
  ): Promise<void> {
    const table = this.dynamoDBClient.getTableName();
    let link: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
    if (linkedUser) {
      const userVer = versionCondition(linkedUser.version, 'cu');
      const userPhoto = photoSnapshotCondition(linkedUser, 'cu');
      link = [{
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(linkedUser.userId) },
          UpdateExpression: 'SET staffId = :staffId, updatedAt = :now, updatedBy = :by, #ver_cu = if_not_exists(#ver_cu, :zero) + :one',
          ConditionExpression: `attribute_exists(entityKey) AND (attribute_not_exists(staffId) OR staffId = :staffId) AND ${userVer.ConditionExpression} AND ${userPhoto.ConditionExpression}`,
          ExpressionAttributeNames: { ...userVer.ExpressionAttributeNames, ...userPhoto.ExpressionAttributeNames },
          ExpressionAttributeValues: {
            ':staffId': staff.staffId,
            ':now': staff.createdAt,
            ':by': context.userId,
            ':zero': 0,
            ':one': 1,
            ...userVer.ExpressionAttributeValues,
            ...userPhoto.ExpressionAttributeValues,
          },
        },
      }];
    }
    const roles = linkedUser ? await rolesBeforeJoin(this.dynamoDBClient, client, context.tenantId, linkedUser.userId) : [];
    try {
      await this.dynamoDBClient.transactWrite(client, [
        { Put: { TableName: table, Item: staff, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        ...link,
        ...assignmentWrites,
        ...(linkedUser
          ? [{
              Put: {
                TableName: table,
                Item: staffLoginLinkedRow(context, staff.staffId, linkedUser, joinSnapshot(
                  { userId: null, staffId: null, roles },
                  staffBeforePhoto && staff.photoKey ? { side: 'staff', was: staffBeforePhoto, copied: staff.photoKey } : undefined,
                )),
              },
            }]
          : []),
      ]);
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'TransactionCanceledException') throw err;
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      const failed = (i: number) => reasons?.[i]?.Code === 'ConditionalCheckFailed';
      if (linkedUser && (failed(1) || !reasons)) {
        throw new BadRequestException({ code: 'USER_ALREADY_LINKED', message: 'This user already backs another staff record' });
      }
      throw new ConflictException({ code: 'STAFF_CREATE_CONFLICT', message: 'The staff record or its primary assignment already exists; nothing was written' });
    }
  }

  /** One email per person in the tenant: no other staff record and no account may hold it. */
  private async assertEmailFree(email: string, staffId: string, context: RequestContext): Promise<void> {
    const holder = await this.getStaffByEmail(email, context);
    if (holder && holder.staffId !== staffId) throw emailInUse();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const users = await this.dynamoDBClient.queryGSI<{ userId: string }>(
      client,
      'GSI1',
      GSIKeyBuilder.emailLookup(email),
      `TENANT#${context.tenantId}`,
      'eq',
    );
    if (users.items.length > 0) throw emailInUse();
  }

  /** A hire date is a correction only while no employment-status change has been recorded. */
  private async hireDateCorrectable(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    staff: Staff,
    context: RequestContext,
  ): Promise<boolean> {
    if (staff.terminationDate) return false;
    const entry = await this.dynamoDBClient.firstMatch(client, context.tenantId, EntityKeyBuilder.staffEmploymentHistory(staff.staffId, ''), {
      filterExpression: 'entityType = :entityType',
      expressionAttributeValues: { ':entityType': 'STAFF_EMPLOYMENT_HISTORY' },
    });
    return !entry;
  }

  /**
   * #1939 — a school's staff list from a spreadsheet. Every row is classified
   * against the tenant's staff (archived included) by one rule; unless a dry
   * run, each `new` row is written through `createStaff`, one at a time, and a
   * row whose create fails becomes a `fix` with the reason. No logins.
   */
  async importStaff(dto: StaffImportDto, context: RequestContext): Promise<StaffImportResultDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = await this.dynamoDBClient.getItem<{ isActive?: boolean }>(client, context.tenantId, EntityKeyBuilder.school(dto.schoolId));
    if (!school) throw new NotFoundException({ code: 'SCHOOL_NOT_FOUND', message: `School ${dto.schoolId} not found` });
    const existing: Staff[] = [];
    await forEachQueryPage<Staff>(this.dynamoDBClient, client, context.tenantId, 'STAFF#', 'entityType = :entityType', { ':entityType': 'STAFF' }, (items) => {
      existing.push(...items);
    });
    const settings = await this.dynamoDBClient.getItem<WorkspaceSettings>(client, context.tenantId, EntityKeyBuilder.workspaceSettings());
    const rows = classifyStaffRows(dto.rows, dto.schoolId, existing, localIsoDate(settings?.regional?.defaultTimezone));
    const asked = (r: (typeof rows)[number], candidates: SamePersonCandidateDto[]) => {
      r.outcome = 'fix';
      const message = candidates.length ? 'Someone here may already be this person' : 'Ask an account admin to add this person';
      r.reasons.push({ code: 'same_person', field: 'general', message, candidates });
    };
    if (dto.dryRun) {
      const preview = await samePersonPreview(this.dynamoDBClient, context);
      for (const r of rows.filter((x) => x.outcome === 'new')) {
        const { candidates, needsAdmin } = preview(staffFacts(r.dto!), r.dto!.samePerson?.differentFrom);
        // A match the asker may not read makes the whole row an account admin's: no candidates, so nothing to answer.
        if (candidates.length || needsAdmin) asked(r, needsAdmin ? [] : candidates);
      }
    } else {
      for (const r of rows.filter((x) => x.outcome === 'new')) {
        try {
          r.staffId = (await this.createStaff(r.dto!, context)).staffId;
        } catch (err) {
          const refusal = err instanceof SamePersonRefusal
            ? (err.getResponse() as { code: string; candidates?: SamePersonCandidateDto[] }) : undefined;
          if (refusal && refusal.code !== 'SAME_PERSON_BEING_ADDED') { asked(r, refusal.candidates ?? []); continue; }
          r.outcome = 'fix';
          r.reasons.push({ code: 'create_failed', field: 'general', message: (err as Error).message || 'Failed to create staff member' });
        }
      }
    }
    const result = staffImportResult(rows, !!dto.dryRun);
    this.logger.log(`importStaff${dto.dryRun ? ' (dry run)' : ''}: schoolId=${dto.schoolId} new=${result.counts.new} fix=${result.counts.fix} skip=${result.counts.skip} imported=${result.imported}`);
    return result;
  }

  private async checkEmailNotExists(email: string, context: RequestContext): Promise<void> {
    const existing = await this.getStaffByEmail(email, context);
    if (existing) {
      throw emailInUse();
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const accounts = await this.dynamoDBClient.queryGSI<User>(
      client, 'GSI1', GSIKeyBuilder.emailLookup(email.trim().toLowerCase()), `TENANT#${context.tenantId}`, 'eq',
    );
    const account = accounts.items[0];
    if (account && (await isStudentOnlyLogin(this.dynamoDBClient, client, context.tenantId, account))) throw emailIsStudentLogin();
  }

  private async checkStaffUniqueIdNotExists(staffUniqueId: string, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    
    // For MVP, do a simple query with filter
    const existing = await this.dynamoDBClient.firstMatch<Staff>(client, context.tenantId, 'STAFF#', {
      filterExpression: 'entityType = :entityType AND staffUniqueId = :staffUniqueId',
      expressionAttributeValues: { ':entityType': 'STAFF', ':staffUniqueId': staffUniqueId },
    });

    if (existing) {
      throw new ConflictException('A staff member with this unique ID already exists');
    }
  }

  private toStaffResponse(staff: Staff): StaffResponseDto {
    return staffEntityToDto(staff);
  }
}

/** What an Add staff request says about the person, for the same-person question. */
function staffFacts(dto: CreateStaffDto) {
  return {
    firstName: dto.firstName, lastName: dto.lastSurname, email: dto.email,
    phone: dto.phone, birthDate: dto.birthDate, staffCode: dto.staffUniqueId,
  };
}

// An unsearched list only drops rows the FilterExpression rejects, so it
// reads in smaller pages than a search does.
const UNSEARCHED_READ_PAGE_SIZE = 100;


/** Whether `staff` matches an already-normalised term on name (any part, or the full name) or email. */
export function staffMatchesSearch(
  staff: Pick<Staff, 'firstName' | 'middleName' | 'lastSurname' | 'email'>,
  term: string,
): boolean {
  const first = staff.firstName ?? '';
  const last = staff.lastSurname ?? '';
  return [
    `${first} ${staff.middleName ?? ''} ${last}`,
    `${first} ${last}`,
    staff.email,
  ].some(candidate => normalizeSearch(candidate).includes(term));
}

const EMPLOYMENT_STATUS_ROUTE = 'PATCH /staff/:staffId/employment-status';

/**
 * CORE-6.B07 (LC-04) — fields `PATCH /staff/:staffId` does not change, with
 * where each one is changed. The lifecycle fields go through the lifecycle
 * command, so a status edit can no longer skip its effects.
 */
export const LOCKED_STAFF_FIELDS: Readonly<Record<string, string>> = {
  employmentStatus: EMPLOYMENT_STATUS_ROUTE,
  terminationDate: EMPLOYMENT_STATUS_ROUTE,
  terminationReason: EMPLOYMENT_STATUS_ROUTE,
  status: EMPLOYMENT_STATUS_ROUTE,
  role: 'POST /staff/:staffId/assignments (a role belongs to a school assignment)',
  hireDate: `corrected here until the first employment-status change; after that, a rehire is ${EMPLOYMENT_STATUS_ROUTE}`,
  email: 'the sign-in identity of the linked login; it is not changed from the staff record',
  userId: 'POST /staff/with-user links a login when the staff member is created',
};

/**
 * 400 STAFF_FIELD_NOT_EDITABLE for any locked field the request changes. A
 * locked field sent with its current value (an edit form sending the whole
 * record back) is ignored, and so is one in `editable` (unlocked for this staff member).
 */
export function assertNoLockedStaffFields(staff: Staff, dto: object, editable: ReadonlySet<string> = new Set()): void {
  const sent = dto as Record<string, unknown>;
  const current = staff as unknown as Record<string, unknown>;
  const changed = Object.entries(LOCKED_STAFF_FIELDS)
    .filter(([field]) => !editable.has(field) && sent[field] !== undefined && sent[field] !== current[field])
    .map(([field, use]) => ({ field, use }));
  if (changed.length) {
    throw new BadRequestException({
      code: 'STAFF_FIELD_NOT_EDITABLE',
      message: `PATCH /staff/:staffId does not change ${changed.map((c) => c.field).join(', ')}`,
      fields: changed,
    });
  }
}

/** CORE-7.B06 — directory order: surname, first name, then id so equal names keep a stable order. */
function directorySortKey(staff: Pick<Staff, 'lastSurname' | 'firstName' | 'staffId'>): string {
  return `${normalizeSearch(staff.lastSurname ?? '')}\u0000${normalizeSearch(staff.firstName ?? '')}\u0000${staff.staffId}`;
}

function encodeDirectoryCursor(key: string): string {
  return Buffer.from(JSON.stringify({ after: key })).toString('base64url');
}

function decodeDirectoryCursor(cursor: string | undefined): string | undefined {
  if (!cursor) return undefined;
  let after: unknown;
  try {
    after = (JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { after?: unknown }).after;
  } catch {
    after = undefined;
  }
  if (typeof after !== 'string') throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'The cursor is not valid for this list' });
  return after;
}
