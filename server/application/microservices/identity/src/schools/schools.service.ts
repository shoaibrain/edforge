/**
 * Schools Service - School management for Identity Service
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import { tenantSetupIncomplete } from '../common/errors/tenant-setup-incomplete';
import { assertVersionRead, onRecordAsRead } from '../common/services/record-as-read';
import { v4 as uuid } from 'uuid';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DEFAULT_ATTENDANCE_BACKLOG_DAYS } from '@aibrains/shared-types';
import { inEffectOn, uncoveredGrades } from './bell-resolution';
import {
  addDays,
  applyWeekChange,
  sameWeek,
  WEEK_CHANGE_MAX_DAYS_AHEAD,
  WEEK_CHANGE_STALE_MS,
} from './school-week-change';
import { resolveSchoolDayNames } from '../common/utils/school-week';
import type { BellSchedule } from '../common/entities/bell-schedule.entity';
import { RoleAssignment, effectiveSchoolRoles } from '../common/entities/role-assignment.entity';
import { flaggedRefusal, academicFlag, localIsoDate, versionGuard } from '@app/common-utils';
import { tenantTimeZone } from '../common/services/tenant-time-zone';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { BellScheduleService } from './bell-schedule.service';
import { RolesService } from '../roles/roles.service';
import { SchoolPurgeService } from './school-purge.service';
import { schoolArchivedError } from '../common/guards/school-archived';
import {
  School,
  createSchoolEntity,
  schoolAddressDtoToEntity,
  schoolAddressEntityToDto,
} from '../common/entities/school.entity';
import {
  Department,
  SchoolConfiguration,
  createDepartmentEntity,
  createSchoolConfigEntity,
  getDefaultConfigForCountry,
  getSchoolRegionForCountry,
} from '../common/entities/department.entity';
import { WorkspaceSettings } from '../common/entities/workspace-settings.entity';
import type { AcademicYear } from '../common/entities/academic-year.entity';
import {
  EntityKeyBuilder,
  RequestContext,
  PaginatedResult,
  SchoolStatus,
} from '../common/entities/base.entity';
import { logoUrlOf, logoVersionOf } from '../branding/branding.types';
import type {
  CreateSchoolDto,
  UpdateSchoolDto,
  SchoolResponseDto,
  CreateDepartmentDto,
  UpdateDepartmentDto,
  DepartmentResponseDto,
  UpdateSchoolConfigDto,
  SchoolConfigResponseDto,
  SchoolPurgeResponseDto,
} from '@aibrains/shared-types';
import {
  coerceAttendancePolicy,
  validateSchoolTypeGradeRange,
  classifyUpdateFields,
  getLockedFieldsMessage,
  // Phase 1 — grade-levels feature
  ORDERED_GRADES,
  reportingBandOverlaps,
  type UpdateSchoolGradeLevelsDto,
} from '@aibrains/shared-types';

function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

/**
 * ACAD-2.B09 (#1256.3) — refuses a grade change that newly enables a
 * reporting band beside the labels that report as it (ECD with PG/NUR, PPC
 * with LKG/UKG), unless the caller confirms it. An overlap the school already
 * had does not block other edits. Behind the identity flag
 * `acadGradeBandOverlap`: off skips it, warn logs and counts
 * `AcadGradeBandOverlap`, enforce refuses.
 */
async function checkBandOverlap(
  previous: readonly string[],
  next: readonly string[],
  confirmed: boolean,
  log: (message: string) => void,
  tenantId: string,
): Promise<void> {
  const mode = await academicFlag('acadGradeBandOverlap', tenantId);
  if ((mode !== 'warn' && mode !== 'enforce') || confirmed) return;
  const had = new Set(reportingBandOverlaps(previous).flatMap((o) => o.labels.map((l) => `${o.band}:${l}`)));
  const overlaps = reportingBandOverlaps(next);
  if (!overlaps.some((o) => o.labels.some((l) => !had.has(`${o.band}:${l}`)))) return;
  log(`grade band overlap mode=${mode} bands=${overlaps.map((o) => o.band).join(',')}`);
  if (!flaggedRefusal(mode, 'AcadGradeBandOverlap', { service: 'identity' })) return;
  throw new BadRequestException({
    code: 'GRADE_BAND_OVERLAP',
    message: 'A reporting band is enabled beside grades that report as it, so reports would count the same pupils twice. Confirm to keep both.',
    meta: { overlaps },
  });
}

/**
 * Phase 1 helper — derive the array of local grade-level codes covered
 * by a `gradeRange: { start, end }`. Used by `schoolEntityToDto` and
 * `updateGradeLevels` to backfill `enabledGradeLevels` for legacy rows
 * that pre-date the field.
 *
 * Differs from shared-types' typed `getGradeLevelsInRange<GradeLevel>`
 * by accepting raw strings (entity field types are `string`, not the
 * narrow union) and returning a plain `string[]`. Returns `[]` for any
 * input that doesn't resolve in `ORDERED_GRADES`.
 */
function deriveLocalGradeCodesInRange(start: string, end: string): string[] {
  const ordered = ORDERED_GRADES as readonly string[];
  const startIdx = ordered.indexOf(start);
  const endIdx = ordered.indexOf(end);
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return [];
  return ordered.slice(startIdx, endIdx + 1);
}
import {
  getActivationRequirements,
  type ActivationRequirementKey,
  type ActivationRequirementCheck,
  type ActivationRequirementsResponse,
} from '@aibrains/shared-types';
import {
  getGovernanceProfile,
  isActiveArchetype,
  type ActiveArchetype,
} from '@aibrains/shared-types';
import { AuditLogEntry, computeFieldChanges } from '../common/entities/audit.entity';

/**
 * Pure entity→DTO mapper. Extracted as a module-level function (rather than a
 * private method) so the round-trip contract can be regression-tested without
 * standing up the full SchoolsService DI graph. Mirrors the pattern of
 * `staffEntityToDto` (Sprint 4 S4.1) and `studentEntityToDto` (post-2026-04-24
 * mapper hotfix) — every field declared on the `School` entity that should
 * surface via `SchoolResponseDto` MUST be copied here. Forgetting a field
 * silently strips it from every response body.
 *
 * Sprint A.22 extracted this from the prior `SchoolsService.toSchoolResponse`
 * private method; behavior unchanged.
 */
export function schoolEntityToDto(school: School): SchoolResponseDto {
  return {
    schoolId: school.schoolId,
    version: school.version,
    schoolCode: school.schoolCode,
    emisSchoolCode: school.emisSchoolCode,
    name: school.name,
    shortName: school.shortName,
    schoolType: school.schoolType,
    gradeRange: school.gradeRange,
    phone: school.phone,
    email: school.email,
    website: school.website,
    address: schoolAddressEntityToDto(school.address),
    principalName: school.principalName,
    principalEmail: school.principalEmail,
    status: school.status,
    timezone: school.timezone,
    locale: school.locale,
    // S0.2: academicCalendarType removed from School response — the AY-level
    // `AcademicYear.calendarType` is the authoritative source. Legacy rows in
    // DDB may still carry the field; we simply stop surfacing it.
    calendarSystem: school.calendarSystem || 'gregorian',
    currentAcademicYearId: school.currentAcademicYearId,
    studentCount: school.studentCount,
    staffCount: school.staffCount,
    teacherCount: school.teacherCount,
    logoUrl: school.logoUrl,
    // Ed-Fi Education Organization Fields
    localEducationAgencyId: school.localEducationAgencyId,
    schoolCategories: school.schoolCategories as SchoolResponseDto['schoolCategories'],
    schoolTypeDescriptor: school.schoolTypeDescriptor as SchoolResponseDto['schoolTypeDescriptor'],
    gradeLevels: school.gradeLevels as SchoolResponseDto['gradeLevels'],
    // Phase 1 — backward-compat backfill. Legacy rows pre-date the
    // enabledGradeLevels field; derive it from gradeRange so every
    // response (GET, list, POST, PATCH) surfaces a populated array.
    // Defensive against rows that somehow lack a gradeRange (test
    // fixtures, partial writes) — fall through to undefined rather
    // than crashing.
    enabledGradeLevels:
      school.enabledGradeLevels ??
      (school.gradeRange
        ? deriveLocalGradeCodesInRange(school.gradeRange.start, school.gradeRange.end)
        : undefined),
    gradeLevelLabels: school.gradeLevelLabels,
    charterStatusDescriptor: school.charterStatusDescriptor as SchoolResponseDto['charterStatusDescriptor'],
    administrativeFundingControlDescriptor: school.administrativeFundingControlDescriptor as SchoolResponseDto['administrativeFundingControlDescriptor'],
    titleIPartASchoolDesignationDescriptor: school.titleIPartASchoolDesignationDescriptor,
    identificationCodes: school.identificationCodes as SchoolResponseDto['identificationCodes'],
    institutionTelephones: school.institutionTelephones as SchoolResponseDto['institutionTelephones'],
    accountabilityRatings: school.accountabilityRatings,
    createdAt: school.createdAt,
    updatedAt: school.updatedAt,
  };
}

/**
 * R4B-7 — a `GET /schools` item names its uploaded logo by version and a
 * cacheable URL, from the stored key alone (no S3 call per school). A school
 * with no uploaded logo keeps whatever legacy `logoUrl` it carries.
 */
function withListLogo(school: School): SchoolResponseDto {
  const dto = schoolEntityToDto(school);
  const key = school.branding?.logoS3Key;
  if (!key) return dto;
  const logoVersion = logoVersionOf(key);
  return { ...dto, logoVersion, logoUrl: logoUrlOf(school.schoolId, logoVersion) };
}

const ARCHIVE_SOURCES: readonly SchoolStatus[] = ['active', 'suspended', 'inactive'];

/** #1628 R4B-4: configuration fields a school Principal may change. */
interface ClaimedWeekChange {
  claimed: SchoolConfiguration;
  startedAt: string;
  record?: { from: string; previousSchoolDays: number[] };
}

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const PRINCIPAL_CONFIG_FIELDS = new Set<string>(['attendanceBacklogDays']);

@Injectable()
export class SchoolsService {
  private readonly logger = new Logger(SchoolsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: IdentityEventsService,
    private readonly auditedWrite: AuditedWriteService,
    private readonly bellScheduleService: BellScheduleService,
    private readonly rolesService: RolesService,
    @Optional() private readonly schoolPurge?: SchoolPurgeService,
  ) {}

  /**
   * #484 — which schools this caller may read.
   *
   * `null` means no restriction: a `TenantAdmin` is tenant-wide by
   * definition. Everyone else sees only the schools they hold an active
   * role assignment at. A caller with no assignments gets an empty set,
   * not an escape hatch.
   *
   * Deliberately built on `RolesService.getUserRoles`, which drops expired
   * assignments — `getRole` does not, so resolving the list and the by-id
   * checks from the same source keeps them from drifting. Per-route
   * reasoning is what left these reads unguarded in the first place.
   */
  private async resolveReadableSchoolIds(
    context: RequestContext,
  ): Promise<Set<string> | null> {
    if (context.globalRole === 'TenantAdmin') return null;

    const roles = await this.rolesService.getUserRoles(context.userId, context);
    return new Set((roles.schoolRoles ?? []).map(r => r.schoolId));
  }

  /**
   * #484 — refuse a read of a school the caller holds no assignment at.
   *
   * Forbidden rather than NotFound: tenant isolation already holds upstream,
   * so the row is known to be in the caller's own tenant and hiding its
   * existence buys nothing while making a legitimate misconfiguration much
   * harder to debug. Mirrors `GET /schools/:schoolId/users`.
   */
  private async assertSchoolReadable(
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    const readable = await this.resolveReadableSchoolIds(context);
    if (readable === null || readable.has(schoolId)) return;

    this.logger.warn(
      `School read denied — no active assignment. tenantId=${context.tenantId} ` +
        `schoolId=${schoolId} actor=${context.userId} globalRole=${context.globalRole}`,
    );
    throw new ForbiddenException(
      'Requires TenantAdmin, or a role assignment at this school',
    );
  }

  /**
   * Create a new school
   */
  async createSchool(
    createDto: CreateSchoolDto,
    context: RequestContext
  ): Promise<SchoolResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Check for duplicate school code
    const existingSchools = await this.dynamoDBClient.query<School>(
      client,
      context.tenantId,
      'SCHOOL#',
      'entityType = :entityType',
      { ':entityType': 'SCHOOL' }
    );

    const duplicateSchool = existingSchools.items.find(
      s => s.schoolCode?.toUpperCase() === createDto.schoolCode?.toUpperCase()
    );

    if (duplicateSchool) {
      throw new ConflictException('A school with this code already exists');
    }

    // Sprint C0.b.3 — `shortName` uniqueness within tenant scope.
    //
    // `shortName` shows up in operator-facing UI as a compact label (header
    // badges, dropdowns, breadcrumbs). Two schools with the same shortName
    // are operationally unworkable — operators can't tell which row they're
    // looking at. Match the schoolCode pattern: case-insensitive compare
    // against the existing tenant-scoped school list.
    //
    // Note: this shares the schoolCode check's TOCTOU race (two concurrent
    // creates with the same shortName could both pass). Race tolerance is
    // acceptable for V1 — operator-driven school creation is sequential per
    // tenant. A future hardening pass (sentinel row + TransactWrite) would
    // close it; tracked as deferrable cleanup once we have a second pilot.
    if (createDto.shortName) {
      const duplicateShortName = existingSchools.items.find(
        s => s.shortName?.toUpperCase() === createDto.shortName?.toUpperCase()
      );
      if (duplicateShortName) {
        this.logger.warn(
          `School create rejected — duplicate shortName. ` +
            `tenantId=${context.tenantId} shortName="${createDto.shortName}" ` +
            `conflictSchoolId=${duplicateShortName.schoolId} actor=${context.userId}`,
        );
        throw new ConflictException({
          message: 'A school with this short name already exists in this tenant',
          errorCode: 'SHORT_NAME_DUPLICATE',
          details: {
            field: 'shortName',
            value: createDto.shortName,
            reason:
              'shortName must be unique per tenant — it appears in UI ' +
              'badges and dropdowns where two collisions would be ' +
              'indistinguishable. Choose a different short name.',
          },
        });
      }
    }

    // Cross-validate schoolType vs gradeRange
    if (createDto.gradeRange) {
      const rangeError = validateSchoolTypeGradeRange(createDto.schoolType, createDto.gradeRange);
      if (rangeError) {
        throw new BadRequestException(rangeError);
      }
    }

    const now = new Date().toISOString();
    const schoolId = uuid();
    const countryCode = (createDto.address as any)?.country || 'USA';
    const countryDefaults = getDefaultConfigForCountry(countryCode);
    const region = getSchoolRegionForCountry(countryCode);

    // Sprint C Gap 1: PABSON tenants must populate `emisSchoolCode` at school
    // creation. The IEMIS school code anchors:
    //   - GSI7-based dedup on bulk student imports (students carry
    //     emisSchoolCode in their import payload).
    //   - Government reporting to Nepal's IEMIS portal.
    //   - Row-level mismatch warnings when the importer sees a student whose
    //     declared school code doesn't match the target school.
    // It's also in FIELD_MUTABILITY.immutable (shared-types 0.29.0) — so
    // once written it cannot be PATCHed. That makes "required at create" the
    // only enforcement point; missing it means the school is effectively
    // un-onboardable into IEMIS flows without a DDB rewrite.
    //
    // The 400 is structured so the wizard can highlight the right field; the
    // shape matches Sprint B's `{ details: { ... } }` envelope that the
    // GlobalExceptionFilter whitelists.
    const tenantRow = await this.dynamoDBClient.getItem<{ archetype?: string }>(
      client,
      context.tenantId,
      EntityKeyBuilder.tenantMetadata(),
    );
    if (!tenantRow) throw tenantSetupIncomplete();
    const archetype = tenantRow.archetype?.toUpperCase();
    // GB1.1 — the governance body is the source of regional defaults, not the
    // school's address country. Fail soft to GENERIC for an unrecognized or
    // missing archetype, matching getActivationRequirements: a Cognito-claim
    // typo or a pre-archetype tenant row should not block school creation.
    const activeArchetype: ActiveArchetype = isActiveArchetype(archetype)
      ? archetype
      : 'GENERIC';
    if (archetype === 'PABSON' && !(createDto as any).emisSchoolCode) {
      this.logger.warn(
        `PABSON create rejected — missing emisSchoolCode. ` +
          `tenantId=${context.tenantId} schoolCode=${createDto.schoolCode} actor=${context.userId}`,
      );
      throw new BadRequestException({
        message: 'emisSchoolCode is required for PABSON tenants',
        errorCode: 'EMIS_CODE_REQUIRED',
        details: {
          archetype: 'PABSON',
          field: 'emisSchoolCode',
          reason:
            'Nepal IEMIS integration requires the government-issued school ' +
            'code at creation. It cannot be added later because it is ' +
            'immutable — rename requires a cross-system migration.',
        },
      });
    }

    // CEHRD issues exactly 9 digits (province/district/local-level/school).
    // The shared `iemisSchoolCodeSchema` stays deliberately loose at 8–10: it
    // is a cross-archetype format guard, and Nepal's width is not a rule the
    // GENERIC archetype — or a future governance body such as CBS or an
    // NGO-run body — should inherit. So the exact width is enforced HERE,
    // where the archetype is known, alongside the presence check above.
    //
    // Width is load-bearing, not cosmetic. The IEMIS student ID is a 16-digit
    // identifier that carries the school's code, so a code of any other
    // length cannot produce a well-formed student ID for that school. The
    // Flash export validator already warns on a non-9-digit code
    // (reporting-snapshot.service.ts) — this stops one being created in the
    // first place, which matters because the field is immutable and a bad
    // code today can only be undone by deleting the school.
    const pabsonCode: string | undefined = createDto.emisSchoolCode;
    if (archetype === 'PABSON' && pabsonCode && !/^\d{9}$/.test(pabsonCode)) {
      this.logger.warn(
        `PABSON create rejected — emisSchoolCode is not 9 digits. ` +
          `tenantId=${context.tenantId} code=${pabsonCode} actor=${context.userId}`,
      );
      throw new BadRequestException({
        message: 'emisSchoolCode must be exactly 9 digits for PABSON tenants',
        errorCode: 'EMIS_CODE_INVALID_WIDTH',
        details: {
          archetype: 'PABSON',
          field: 'emisSchoolCode',
          reason:
            'CEHRD issues 9-digit IEMIS school codes encoding province, ' +
            'district, local level and school. The code is immutable once ' +
            'saved, and the 16-digit IEMIS student ID carries it, so a code ' +
            'of another length cannot produce valid student IDs for this school.',
        },
      });
    }

    // Sprint 1 S1.3 — cross-tenant IEMIS School Code uniqueness.
    //
    // An IEMIS School Code is issued by the local municipality to exactly
    // one school. Two EdForge tenants claiming the same code is a data-
    // integrity red flag: either one of them typo'd the code, or both are
    // trying to operate the same physical school (which indicates a
    // tenant-onboarding mistake). In either case, EdForge rejects at
    // create time rather than silently letting the collision land — the
    // field is immutable, so the only recovery from a bad code is a
    // cross-tenant delete.
    //
    // The check uses the SYSTEM client (not tenant-scoped) because the
    // lookup spans all tenants. GSI8 is sparse on emisSchoolCode so
    // cardinality is small (one row per school that has a code).
    const emisSchoolCode = (createDto as any).emisSchoolCode as string | undefined;
    if (emisSchoolCode) {
      const systemClient = this.dynamoDBClient.getSystemClient();
      const existing = await this.dynamoDBClient.queryGSI<{ tenantId: string; schoolId: string }>(
        systemClient,
        'GSI8',
        emisSchoolCode,
      );
      if (existing.items.length > 0) {
        const conflictSchoolId = existing.items[0].schoolId;
        // Log for operator visibility, but expose only the high-level
        // reason to the caller (the conflicting tenantId / schoolId are
        // not the requester's to know).
        this.logger.warn(
          `Cross-tenant IEMIS School Code collision: code=${emisSchoolCode} ` +
            `requester=${context.tenantId} conflictSchoolId=${conflictSchoolId}`,
        );
        throw new ConflictException({
          message: 'IEMIS School Code is already in use by another tenant',
          errorCode: 'DUPLICATE_IEMIS_CODE',
          details: {
            field: 'emisSchoolCode',
            reason:
              'Each IEMIS School Code maps to exactly one school nationally. ' +
              'If you believe this is an error, contact EdForge support — the ' +
              'code is immutable so we cannot silently reassign it.',
          },
        });
      }
    }

    // Validate LEA reference if provided
    if (createDto.localEducationAgencyId) {
      const leaExists = await this.dynamoDBClient.getItem(
        client,
        context.tenantId,
        EntityKeyBuilder.lea(createDto.localEducationAgencyId)
      );
      if (!leaExists) {
        throw new BadRequestException(
          `Local Education Agency with ID '${createDto.localEducationAgencyId}' not found within this tenant`
        );
      }
    }

    const school = createSchoolEntity(
      context.tenantId,
      schoolId,
      {
        schoolCode: createDto.schoolCode,
        emisSchoolCode: emisSchoolCode,
        // Sparse GSI8 — populated only when an IEMIS code is present, so
        // the index stays small. The SK carries tenant+school context so
        // an ops query from the console can see which tenant holds the
        // code without round-tripping to the main row.
        gsi8pk: emisSchoolCode,
        gsi8sk: emisSchoolCode
          ? `TENANT#${context.tenantId}#SCHOOL#${schoolId}`
          : undefined,
        name: createDto.name,
        shortName: createDto.shortName,
        schoolType: createDto.schoolType,
        gradeRange: createDto.gradeRange as { start: string; end: string },
        phone: createDto.phone,
        email: createDto.email,
        website: createDto.website,
        address: schoolAddressDtoToEntity(createDto.address),
        principalName: createDto.principalName,
        principalEmail: createDto.principalEmail,
        status: 'setup',
        timezone: createDto.timezone || region.timezone,
        locale: createDto.locale || region.locale,
        academicCalendarType: createDto.academicCalendarType || countryDefaults.academicCalendarType,
        calendarSystem:
          (createDto as any).calendarSystem ||
          getGovernanceProfile(activeArchetype).regional.defaultCalendarSystem,
        logoUrl: createDto.logoUrl,
        // Ed-Fi Education Organization Fields
        localEducationAgencyId: createDto.localEducationAgencyId,
        schoolCategories: createDto.schoolCategories as string[] | undefined,
        // C0.b.4 — DTO already carries the validated SchoolTypeDescriptor
        // enum via CreateSchoolDtoZ; pass through without a string-widening
        // cast so the entity field's enum constraint is preserved end-to-end.
        schoolTypeDescriptor: createDto.schoolTypeDescriptor,
        gradeLevels: createDto.gradeLevels as string[] | undefined,
        charterStatusDescriptor: createDto.charterStatusDescriptor as string | undefined,
        administrativeFundingControlDescriptor: createDto.administrativeFundingControlDescriptor as string | undefined,
        titleIPartASchoolDesignationDescriptor: createDto.titleIPartASchoolDesignationDescriptor,
        identificationCodes: createDto.identificationCodes as any,
        institutionTelephones: createDto.institutionTelephones as any,
        accountabilityRatings: createDto.accountabilityRatings as any,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    // S2.T1: inherit the tenant's default attendance policy. Falls back to
    // undefined (the academics resolver applies the archetype default) when the
    // workspace-settings row hasn't been seeded yet OR the read fails. The school
    // row is already written above, so a transient DDB error here must degrade to
    // undefined rather than propagate and skip the config putItem below — that
    // would orphan the school with no config row. Fail-soft, matching the
    // bell-schedule preset seed further down.
    let inheritedAttendancePolicy: SchoolConfiguration['attendancePolicy'];
    try {
      const wsSettings = await this.dynamoDBClient.getItem<WorkspaceSettings>(
        client,
        context.tenantId,
        EntityKeyBuilder.workspaceSettings(),
      );
      // Coerce legacy stored values (daily/period/both) to the current enum.
      inheritedAttendancePolicy = coerceAttendancePolicy(wsSettings?.policies?.defaultAttendancePolicy);
    } catch (err) {
      this.logger.warn(
        `attendance-policy inheritance read FAILED for school ${schoolId} ` +
          `(tenant=${context.tenantId}): ${(err as Error).message}. ` +
          `School config created without an inherited default; the academics ` +
          `resolver applies the archetype default.`,
      );
    }

    // Eagerly create default config — country-aware defaults
    const config = createSchoolConfigEntity(
      context.tenantId,
      schoolId,
      {
        ...countryDefaults,
        academicCalendarType: createDto.academicCalendarType || countryDefaults.academicCalendarType,
        attendancePolicy: inheritedAttendancePolicy,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );
    // One transaction: a school without its config row cannot be configured, and
    // a retried create is refused because the school code is already taken.
    const TableName = this.dynamoDBClient.getTableName();
    await this.dynamoDBClient.transactWrite(
      client,
      [school, config].map((Item) => ({
        Put: { TableName, Item, ConditionExpression: 'attribute_not_exists(entityKey)' },
      })),
    );

    // Sprint C.3 — seed the archetype-canonical academic bell-schedule as
    // the school's default. PABSON gets the 7-period Sun-Fri shift,
    // GENERIC gets the US 7-period day (both already shipped via
    // ARCHETYPE_BELL_PRESETS / applyPreset). Fail-soft: a failure here
    // leaves the school+config intact and the operator can re-run via
    // `POST /schools/:id/bell-schedules/preset`. Without this the
    // C.4-tightened activation gate would refuse the school until the
    // operator manually applied a preset.
    try {
      await this.bellScheduleService.applyPreset(
        schoolId,
        {
          type: 'academic',
          effectiveDate: localIsoDate(await tenantTimeZone(this.dynamoDBClient, context)),
          isDefault: true,
        },
        context,
      );
    } catch (err) {
      this.logger.warn(
        `bell-schedule preset seed FAILED for school ${schoolId} ` +
          `(archetype=${activeArchetype}): ${(err as Error).message}. ` +
          `School created; operator can retry via POST /schools/${schoolId}/bell-schedules/preset.`,
      );
    }

    this.logger.log(
      `School created: ${school.name} (${schoolId}) with default config` +
        (archetype === 'PABSON'
          ? ` [PABSON emisSchoolCode=${(createDto as any).emisSchoolCode}]`
          : ''),
    );

    // Publish school created event (non-blocking)
    this.eventsService.publishSchoolCreated(
      context.tenantId,
      schoolId,
      createDto.schoolCode,
      createDto.name,
      createDto.schoolType
    ).catch(err => this.logger.error('Failed to publish SchoolCreated event', err));

    return schoolEntityToDto(school);
  }

  /**
   * Get school by ID
   */
  async getSchool(
    schoolId: string,
    context: RequestContext
  ): Promise<SchoolResponseDto> {
    // #484 — scoping the listing alone would only downgrade the disclosure
    // to "needs an id", and ids are not secrets.
    await this.assertSchoolReadable(schoolId, context);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId)
    );

    if (!school) {
      throw new NotFoundException('School not found');
    }

    return schoolEntityToDto(school);
  }

  /**
   * List all schools for tenant.
   *
   * No DynamoDB-level Limit is used because sub-entities (calendar dates,
   * departments, configs, etc.) share the SCHOOL# sort-key prefix and
   * outnumber actual school entities ~400:1. DynamoDB's Limit caps items
   * *evaluated*, not items *returned* after FilterExpression, so a Limit
   * of 51 can return ≤1 school while reporting hasMore=false.
   *
   * Instead we paginate through all 1MB DynamoDB pages and apply the
   * requested limit at the application level — safe because school count
   * per tenant is naturally bounded (< 100).
   */
  async listSchools(
    context: RequestContext,
    limit: number = 50,
    leaId?: string,
    statuses?: readonly SchoolStatus[],
    options: { cursor?: string; includeCurrentYear?: boolean } = {},
  ): Promise<PaginatedResult<SchoolResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Build filter: always by entityType, optionally by LEA (cc33d5c pattern).
    const filterParts = ['entityType = :entityType'];
    const exprValues: Record<string, any> = { ':entityType': 'SCHOOL' };

    if (leaId) {
      filterParts.push('localEducationAgencyId = :leaId');
      exprValues[':leaId'] = leaId;
    }
    // #1569 BA15: the year rows come from the same partition read, so a current-year
    // summary per school costs no extra queries.
    let filterExpression = filterParts.join(' AND ');
    if (options.includeCurrentYear) {
      filterExpression = `(${filterExpression}) OR entityType = :yearType`;
      exprValues[':yearType'] = 'ACADEMIC_YEAR';
    }

    // Paginate through all DynamoDB pages to collect every school.
    const allRows: Array<School | AcademicYear> = [];
    let exclusiveStartKey: Record<string, any> | undefined;

    do {
      const result = await this.dynamoDBClient.query<School>(
        client,
        context.tenantId,
        'SCHOOL#',
        filterExpression,
        exprValues,
        undefined,
        undefined, // no DynamoDB Limit — avoids filter starvation
        exclusiveStartKey
      );
      allRows.push(...(result.items as Array<School | AcademicYear>));
      exclusiveStartKey = result.lastEvaluatedKey
        ? JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString())
        : undefined;
    } while (exclusiveStartKey);

    // #484 — scope to the caller's assignments BEFORE paginating, so `limit`
    // and `hasMore` describe what this caller may actually see. Filtering
    // after the slice would leak the existence of other schools through the
    // counts even while withholding their rows.
    const allSchools = allRows.filter((r): r is School => r.entityType === 'SCHOOL');
    const currentYears = new Map<string, AcademicYear>();
    for (const row of allRows) {
      if (row.entityType === 'ACADEMIC_YEAR' && (row as AcademicYear).isCurrent === true && (row as { isActive?: boolean }).isActive !== false) {
        currentYears.set((row as AcademicYear).schoolId, row as AcademicYear);
      }
    }
    const readable = await this.resolveReadableSchoolIds(context);
    // R4B-8 — archived schools are hidden unless `?status=` names them.
    const wanted = (status: SchoolStatus | undefined) =>
      statuses ? statuses.includes(status ?? 'setup') : status !== 'archived';
    const visibleSchools = allSchools.filter(
      s => (readable === null || readable.has(s.schoolId)) && wanted(s.status),
    );

    // Application-level pagination. The cursor is the last school id returned, over the
    // list in school-id order, so a page boundary survives schools being added or removed.
    visibleSchools.sort((a, b) => (a.schoolId < b.schoolId ? -1 : a.schoolId > b.schoolId ? 1 : 0));
    let after = 0;
    if (options.cursor) {
      let lastId: string;
      try {
        lastId = Buffer.from(options.cursor, 'base64').toString('utf8');
      } catch {
        lastId = '';
      }
      if (!lastId) throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'cursor is not valid' });
      after = visibleSchools.findIndex((s) => s.schoolId > lastId);
      if (after < 0) after = visibleSchools.length;
    }
    const rest = visibleSchools.slice(after);
    const hasMore = rest.length > limit;
    const returnSchools = hasMore ? rest.slice(0, limit) : rest;
    const withYear = (s: School): SchoolResponseDto => {
      const dto = withListLogo(s);
      if (!options.includeCurrentYear) return dto;
      const y = currentYears.get(s.schoolId);
      return { ...dto, currentYear: y ? { yearId: y.yearId, name: y.name, status: y.status, startDate: y.startDate, endDate: y.endDate } : null };
    };

    return {
      items: returnSchools.map(withYear),
      lastEvaluatedKey: hasMore ? Buffer.from(returnSchools[returnSchools.length - 1].schoolId, 'utf8').toString('base64') : undefined,
      hasMore,
    };
  }

  /**
   * Update school
   */
  async updateSchool(
    schoolId: string,
    updateDto: UpdateSchoolDto,
    context: RequestContext
  ): Promise<SchoolResponseDto> {
    return onRecordAsRead(() => this.updateSchoolOnce(schoolId, updateDto, context));
  }

  private async updateSchoolOnce(
    schoolId: string,
    dto: UpdateSchoolDto,
    context: RequestContext
  ): Promise<SchoolResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      true,
    );

    if (!school) {
      throw new NotFoundException('School not found');
    }
    const { expectedVersion, ...updateDto } = dto;
    assertVersionRead(expectedVersion, school);

    // Field governance: check mutability
    const { immutable, locked } = classifyUpdateFields(updateDto as Record<string, any>);
    if (immutable.length > 0) {
      throw new BadRequestException(`The following fields cannot be changed after creation: ${immutable.map(f => `"${f}"`).join(', ')}`);
    }

    // P0.17 — deprecation warning for school-level regional fields.
    // Decision #3: regional settings live at the tenant level only. Schools
    // must not override `timezone`/`locale`/`calendarSystem`/`academicCalendarType`.
    // P0 emits a warning (don't reject yet — would break existing flows);
    // P1 removes these from the DTO and entity entirely.
    const regionalFieldsAtSchoolLevel = (
      ['timezone', 'locale', 'calendarSystem', 'academicCalendarType'] as const
    ).filter((k) => (updateDto as any)[k] !== undefined);
    if (regionalFieldsAtSchoolLevel.length > 0) {
      this.logger.warn(
        `DEPRECATED school-level regional fields written: ${regionalFieldsAtSchoolLevel.join(', ')}. ` +
          `These fields are moving to tenant-level only (Project Midnight Lockin decision #3, P1). ` +
          `schoolId=${schoolId} tenantId=${context.tenantId} actor=${context.userId}`,
      );
    }

    // #1569 BA10 — a rename re-checks the tenant-wide short-name uniqueness create enforces.
    if (updateDto.shortName && updateDto.shortName.toUpperCase() !== school.shortName?.toUpperCase()) {
      const everySchool = await this.dynamoDBClient.query<School>(
        client, context.tenantId, 'SCHOOL#', 'entityType = :entityType', { ':entityType': 'SCHOOL' },
      );
      const clash = everySchool.items.find((s) => s.schoolId !== schoolId && s.shortName?.toUpperCase() === updateDto.shortName?.toUpperCase());
      if (clash) {
        throw new ConflictException({
          message: 'A school with this short name already exists in this tenant',
          errorCode: 'SHORT_NAME_DUPLICATE',
          details: { field: 'shortName', value: updateDto.shortName },
        });
      }
    }

    // Check for locked-during-active-year fields (without emergency override)
    const forceOverride = (updateDto as any).forceOverride === true;
    const overrideReason = (updateDto as any).overrideReason as string | undefined;
    if (locked.length > 0) {
      // Query for active academic years
      const academicYears = await this.dynamoDBClient.firstMatch(client, context.tenantId, `SCHOOL#${schoolId}#YEAR#`, {
        filterExpression: 'entityType = :et AND #s = :active',
        expressionAttributeValues: { ':et': 'ACADEMIC_YEAR', ':active': 'active' },
        expressionAttributeNames: { '#s': 'status' },
      });
      const hasActiveYear = academicYears !== undefined;

      if (hasActiveYear) {
        if (!forceOverride) {
          throw new BadRequestException(getLockedFieldsMessage(locked));
        }
        if (!overrideReason) {
          throw new BadRequestException('Override reason is required when force-overriding locked fields');
        }
        this.logger.warn(`FORCE OVERRIDE: User ${context.userId} overriding locked fields [${locked.join(', ')}] on school ${schoolId}. Reason: ${overrideReason}`);
      }
    }

    // Cross-validate schoolType vs gradeRange (use updated values or fall back to existing)
    const effectiveSchoolType = updateDto.schoolType || school.schoolType;
    const effectiveGradeRange = updateDto.gradeRange || school.gradeRange;
    if (effectiveSchoolType && effectiveGradeRange) {
      const rangeError = validateSchoolTypeGradeRange(effectiveSchoolType, effectiveGradeRange);
      if (rangeError) {
        throw new BadRequestException(rangeError);
      }
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    // Validate LEA reference if being updated
    if (updateDto.localEducationAgencyId) {
      const leaExists = await this.dynamoDBClient.getItem(
        client,
        context.tenantId,
        EntityKeyBuilder.lea(updateDto.localEducationAgencyId)
      );
      if (!leaExists) {
        throw new BadRequestException(
          `Local Education Agency with ID '${updateDto.localEducationAgencyId}' not found within this tenant`
        );
      }
    }

    // Use expression attribute names for all fields to avoid DynamoDB reserved keyword issues
    const simpleFields = [
      'name', 'shortName', 'schoolType', 'phone', 'email', 'website',
      'principalName', 'principalEmail', 'timezone', 'currentAcademicYearId', 'logoUrl',
      'schoolTypeDescriptor', 'charterStatusDescriptor',
      'administrativeFundingControlDescriptor', 'titleIPartASchoolDesignationDescriptor',
    ];

    for (const field of simpleFields) {
      if (updateDto[field as keyof UpdateSchoolDto] !== undefined) {
        updates.push(`#${field} = :${field}`);
        values[`:${field}`] = updateDto[field as keyof UpdateSchoolDto];
        names[`#${field}`] = field;
      }
    }

    // NOTE: status is NOT settable via updateSchool — use transitionStatus() instead

    if (updateDto.gradeRange) {
      updates.push('#gradeRange = :gradeRange');
      values[':gradeRange'] = updateDto.gradeRange;
      names['#gradeRange'] = 'gradeRange';
    }

    if (updateDto.address) {
      updates.push('#address = :address');
      values[':address'] = schoolAddressDtoToEntity(updateDto.address);
      names['#address'] = 'address';
    }

    // Handle localEducationAgencyId (null means unlink from LEA)
    if (updateDto.localEducationAgencyId !== undefined) {
      updates.push('#localEducationAgencyId = :localEducationAgencyId');
      values[':localEducationAgencyId'] = updateDto.localEducationAgencyId;
      names['#localEducationAgencyId'] = 'localEducationAgencyId';
    }

    if (updateDto.enabledGradeLevels !== undefined) {
      await checkBandOverlap(
        school.enabledGradeLevels ?? (school.gradeRange ? deriveLocalGradeCodesInRange(school.gradeRange.start, school.gradeRange.end) : []),
        updateDto.enabledGradeLevels,
        false,
        (m) => this.logger.warn(`updateSchool: ${m} schoolId=${schoolId}`),
        context.tenantId,
      );
    }

    // Ed-Fi array fields
    const arrayFields = [
      'schoolCategories', 'gradeLevels', 'identificationCodes',
      'institutionTelephones', 'accountabilityRatings',
      // Phase 1 — grade-levels feature. The dedicated PATCH
      // /schools/:schoolId/grade-levels endpoint is the preferred path
      // (gates on gradelevels:edit permission), but this generic
      // update also accepts the field so workflows that touch grade
      // levels alongside other school metadata can do so atomically.
      'enabledGradeLevels',
    ] as const;
    for (const field of arrayFields) {
      if ((updateDto as any)[field] !== undefined) {
        updates.push(`#${field} = :${field}`);
        values[`:${field}`] = (updateDto as any)[field];
        names[`#${field}`] = field;
      }
    }

    if (updateDto.gradeLevelLabels !== undefined) {
      updates.push('#gradeLevelLabels = :gradeLevelLabels');
      values[':gradeLevelLabels'] = updateDto.gradeLevelLabels;
      names['#gradeLevelLabels'] = 'gradeLevelLabels';
    }

    if (updates.length === 0) {
      return schoolEntityToDto(school);
    }

    updates.push('#updatedAt = :updatedAt', '#updatedBy = :updatedBy', '#version = if_not_exists(#version, :zero) + :inc');
    values[':zero'] = 0;
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#updatedAt'] = 'updatedAt';
    names['#updatedBy'] = 'updatedBy';
    names['#version'] = 'version';

    const guard = versionGuard(school);
    const updatedSchool = await this.dynamoDBClient.updateItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      `SET ${updates.join(', ')}`,
      { ...values, ...guard.values },
      guard.condition,
      names
    );

    this.logger.log(`School updated: ${schoolId}`);

    const fieldChanges = computeFieldChanges(school as Record<string, any>, updateDto as Record<string, any>);
    if (fieldChanges.length > 0) {
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'SCHOOL',
        targetEntityId: schoolId,
        action: 'update',
        changes: fieldChanges,
        reason: overrideReason,
        severity: forceOverride ? 'high' : 'normal',
      });
    }

    // Publish school updated event (non-blocking)
    const updatedFields = Object.keys(updateDto).filter(k => updateDto[k as keyof UpdateSchoolDto] !== undefined);
    this.eventsService.publishSchoolUpdated(
      context.tenantId,
      schoolId,
      updatedFields
    ).catch(err => this.logger.error('Failed to publish SchoolUpdated event', err));

    return schoolEntityToDto(updatedSchool);
  }

  /**
   * Phase 1 — dedicated grade-levels updater.
   *
   * Differs from the generic `updateSchool` in three ways:
   *   1. Validates every code against the shared-types ORDERED_GRADES
   *      catalog (rejects unknown codes with 400).
   *   2. Computes the diff between previous + new `enabledGradeLevels`
   *      and surfaces it in both the audit log and the emitted event
   *      (`added: [], removed: []`) so downstream consumers (academics,
   *      analytics, reporting) can react.
   *   3. Designed to be gated by the `gradelevels:edit` ABAC permission
   *      at the controller boundary, not generic school:edit.
   *
   * For Phase 1 referential integrity is *not* synchronously enforced
   * here (academics owns courses/sections/enrollments and the codebase
   * has no synchronous cross-service call pattern). The emitted
   * `SchoolGradeLevelsUpdated` event lets academics surface conflicts
   * asynchronously — Phase 3 wires the response loop.
   */
  async updateGradeLevels(
    schoolId: string,
    updateDto: UpdateSchoolGradeLevelsDto,
    context: RequestContext,
  ): Promise<SchoolResponseDto> {
    return onRecordAsRead(() => this.updateGradeLevelsOnce(schoolId, updateDto, context));
  }

  private async updateGradeLevelsOnce(
    schoolId: string,
    updateDto: UpdateSchoolGradeLevelsDto,
    context: RequestContext,
  ): Promise<SchoolResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      true,
    );

    if (!school) {
      throw new NotFoundException('School not found');
    }
    assertVersionRead(updateDto.expectedVersion, school);

    // Validate every code against the catalog (Zod refinement also runs
    // at the controller boundary, but defense-in-depth at the service
    // boundary catches any future caller that bypasses the DTO).
    const orderedSet = new Set<string>(ORDERED_GRADES);
    for (const code of updateDto.enabledGradeLevels) {
      if (!orderedSet.has(code)) {
        throw new BadRequestException(
          `Unknown grade code: '${code}'. All codes must exist in the shared-types ORDERED_GRADES catalog.`,
        );
      }
    }
    if (updateDto.enabledGradeLevels.length === 0) {
      throw new BadRequestException('enabledGradeLevels must contain at least one grade code');
    }

    // Diff against the current state (or its backfill derivation) so the
    // audit event carries actionable info instead of just "changed".
    const previousEnabled: string[] =
      school.enabledGradeLevels ??
      (school.gradeRange
        ? deriveLocalGradeCodesInRange(school.gradeRange.start, school.gradeRange.end)
        : []);
    await checkBandOverlap(
      previousEnabled,
      updateDto.enabledGradeLevels,
      updateDto.confirmBandOverlap === true,
      (m) => this.logger.warn(`updateGradeLevels: ${m} schoolId=${schoolId}`),
      context.tenantId,
    );

    const previousSet = new Set(previousEnabled);
    const newSet = new Set(updateDto.enabledGradeLevels);
    const added = updateDto.enabledGradeLevels.filter((c) => !previousSet.has(c));
    const removed = previousEnabled.filter((c) => !newSet.has(c));

    const updates: string[] = ['#enabledGradeLevels = :enabledGradeLevels'];
    const values: Record<string, any> = { ':enabledGradeLevels': updateDto.enabledGradeLevels };
    const names: Record<string, string> = { '#enabledGradeLevels': 'enabledGradeLevels' };

    if (updateDto.gradeLevelLabels !== undefined) {
      updates.push('#gradeLevelLabels = :gradeLevelLabels');
      values[':gradeLevelLabels'] = updateDto.gradeLevelLabels;
      names['#gradeLevelLabels'] = 'gradeLevelLabels';
    }

    updates.push('#updatedAt = :updatedAt', '#updatedBy = :updatedBy', '#version = if_not_exists(#version, :zero) + :inc');
    values[':zero'] = 0;
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#updatedAt'] = 'updatedAt';
    names['#updatedBy'] = 'updatedBy';
    names['#version'] = 'version';

    const guard = versionGuard(school);
    const updatedSchool = await this.dynamoDBClient.updateItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      `SET ${updates.join(', ')}`,
      { ...values, ...guard.values },
      guard.condition,
      names,
    );

    this.logger.log(
      `School grade levels updated: ${schoolId} (+${added.length}/-${removed.length})`,
    );

    // Audit log (non-blocking). The diff is encoded as two changes so
    // the AuditLog UI can render add/remove distinctly.
    const auditChanges = [
      {
        field: 'enabledGradeLevels',
        oldValue: previousEnabled,
        newValue: updateDto.enabledGradeLevels,
      },
      ...(updateDto.gradeLevelLabels !== undefined
        ? [
            {
              field: 'gradeLevelLabels',
              oldValue: school.gradeLevelLabels ?? null,
              newValue: updateDto.gradeLevelLabels,
            },
          ]
        : []),
    ];
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'SCHOOL',
      targetEntityId: schoolId,
      action: 'update',
      changes: auditChanges,
      severity: 'normal',
    });

    // Emit the dedicated event so academics + analytics + reporting can
    // react (Phase 3 wires the consumers). Non-blocking — the update
    // succeeded regardless of event delivery.
    this.eventsService
      .publishSchoolGradeLevelsUpdated(
        context.tenantId,
        schoolId,
        updateDto.enabledGradeLevels,
        added,
        removed,
      )
      .catch((err) =>
        this.logger.error('Failed to publish SchoolGradeLevelsUpdated event', err),
      );

    return schoolEntityToDto(updatedSchool);
  }

  /**
   * Transition school status with validation and preconditions
   */
  async transitionStatus(
    schoolId: string,
    newStatus: SchoolStatus,
    context: RequestContext
  ): Promise<SchoolResponseDto> {
    return onRecordAsRead(() => this.transitionStatusOnce(schoolId, newStatus, context));
  }

  private async transitionStatusOnce(
    schoolId: string,
    newStatus: SchoolStatus,
    context: RequestContext
  ): Promise<SchoolResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      true,
    );

    if (!school) {
      throw new NotFoundException('School not found');
    }

    const currentStatus: SchoolStatus = school.status || 'setup';
    // R4B-8 — an archived school returns to the status it was archived from,
    // or to inactive. A `setup` school is deleted, not archived.
    const unarchiveTo: SchoolStatus[] = [
      ...new Set<SchoolStatus>([
        ...(school.statusBeforeArchive && ARCHIVE_SOURCES.includes(school.statusBeforeArchive)
          ? [school.statusBeforeArchive]
          : []),
        'inactive',
      ]),
    ];
    const VALID_TRANSITIONS: Record<SchoolStatus, SchoolStatus[]> = {
      setup: ['active'],
      active: ['suspended', 'inactive', 'closed', 'archived'],
      suspended: ['active', 'archived'],
      inactive: ['active', 'archived'],
      closed: [],
      archived: unarchiveTo,
    };

    const allowed = VALID_TRANSITIONS[currentStatus] || [];

    if ((newStatus === 'archived' || currentStatus === 'archived') && context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException({
        code: 'SCHOOL_ARCHIVE_FORBIDDEN',
        message: 'Only a TenantAdmin can archive or unarchive a school',
      });
    }

    if (!allowed.includes(newStatus)) {
      throw new BadRequestException(
        `Cannot transition from '${currentStatus}' to '${newStatus}'. Allowed: ${allowed.join(', ') || 'none'}`
      );
    }

    // S0.6: archetype-aware activation gate. The prior implementation
    // accepted any school with ≥1 AcademicYear, regardless of whether
    // that year was active, had terms, had a bell schedule, or had a
    // calendar generated. For PABSON schools the realistic gate is all
    // four. The set is data-driven (packages/shared-types/src/archetype/
    // activation-requirements.ts) so adding a new archetype is a config
    // edit, not a code branch — Plan §J invariant #8.
    if (currentStatus === 'setup' && newStatus === 'active') {
      const evaluation = await this.evaluateActivationRequirements(schoolId, context);
      if (!evaluation.canActivate) {
        const missing = evaluation.requirements.filter(r => !r.met);
        throw new BadRequestException({
          message:
            `Cannot activate school: ${missing.length} required setup ` +
            `${missing.length === 1 ? 'task is' : 'tasks are'} incomplete.`,
          errorCode: 'ACTIVATION_REQUIREMENTS_NOT_MET',
          details: {
            archetype: evaluation.archetype,
            missing: missing.map(r => ({
              key: r.key,
              label: r.label,
              current: r.current,
              required: r.required,
            })),
          },
        });
      }
    }

    if (newStatus === 'closed') {
      // active→closed: requires no active academic year
      const activeYears = await this.dynamoDBClient.firstMatch(client, context.tenantId, `SCHOOL#${schoolId}#YEAR#`, {
        filterExpression: 'entityType = :et AND #s = :active',
        expressionAttributeValues: { ':et': 'ACADEMIC_YEAR', ':active': 'active' },
        expressionAttributeNames: { '#s': 'status' },
      });
      if (activeYears !== undefined) {
        throw new BadRequestException(
          'Cannot close school: complete or archive all active academic years first'
        );
      }
    }

    const now = new Date().toISOString();
    const values: Record<string, unknown> = {
      ':status': newStatus,
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
    };
    const names: Record<string, string> = {
      '#status': 'status', '#updatedAt': 'updatedAt', '#updatedBy': 'updatedBy', '#version': 'version',
    };
    let updateExpression = 'SET #status = :status, #updatedAt = :updatedAt, #updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc';
    const guard = versionGuard(school);
    Object.assign(values, { ':zero': 0, ...guard.values });
    if (newStatus === 'archived') {
      updateExpression += ', #statusBeforeArchive = :statusBeforeArchive';
      values[':statusBeforeArchive'] = currentStatus;
      names['#statusBeforeArchive'] = 'statusBeforeArchive';
    } else if (currentStatus === 'archived') {
      updateExpression += ' REMOVE #statusBeforeArchive';
      names['#statusBeforeArchive'] = 'statusBeforeArchive';
    }
    const updatedSchool = await this.dynamoDBClient.updateItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      updateExpression,
      values,
      guard.condition,
      names,
    );

    this.logger.log(`School ${schoolId} status: ${currentStatus} → ${newStatus}`);

    // S0.8: route audit emission through AuditedWriteService for uniform
    // shape + error handling. Helper is fire-and-forget on errors — see
    // the design note at common/services/audited-write.service.ts.
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'SCHOOL',
      targetEntityId: schoolId,
      action: 'status_change',
      changes: [{ field: 'status', oldValue: currentStatus, newValue: newStatus }],
    });

    this.eventsService.publishSchoolUpdated(
      context.tenantId,
      schoolId,
      ['status']
    ).catch(err => this.logger.error('Failed to publish SchoolUpdated event', err));

    return schoolEntityToDto(updatedSchool);
  }

  /**
   * S0.6 — Evaluate the archetype-aware activation requirements for a
   * school. Returns one check result per requirement (with current vs
   * required counts) plus a `canActivate` rollup. Used by both the
   * activation gate in `transitionStatus` and by
   * `GET /:schoolId/activation-requirements` so the frontend setup
   * checklist renders the same truth the backend would enforce.
   */
  async evaluateActivationRequirements(
    schoolId: string,
    context: RequestContext,
  ): Promise<ActivationRequirementsResponse> {
    const client = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );

    // Guard against the not-our-school case before any further work.
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
    );
    if (!school) {
      throw new NotFoundException('School not found');
    }

    // Resolve the tenant's archetype. Unknown / missing → GENERIC, per
    // the locale defaults table. Fail-loud here would block legitimate
    // operations on a Cognito-claim typo, which is strictly worse than
    // under-gating on activation.
    const tenantRow = await this.dynamoDBClient.getItem<{ archetype?: string }>(
      client,
      context.tenantId,
      EntityKeyBuilder.tenantMetadata(),
    );
    const archetypeStr = tenantRow?.archetype?.toUpperCase() ?? 'GENERIC';
    const config = getActivationRequirements(archetypeStr);

    // CF-08 — resolve the school's current academic year once (paginated) so
    // year-scoped checks (grading_periods, calendar_generated) evaluate
    // against the current year instead of stale prior years.
    const currentYear = await this.findCurrentAcademicYear(schoolId, context);

    // Check each requirement.
    const checks: ActivationRequirementCheck[] = [];
    for (const req of config.requirements) {
      const current = await this.countRequirementResource(
        req.key,
        schoolId,
        context,
        currentYear,
      );
      const grandfathered =
        req.key === 'bell_schedule' && school.status === 'active';
      checks.push({
        key: req.key,
        label: req.label,
        required: req.minCount,
        current,
        met: grandfathered || current >= req.minCount,
      });
    }

    return {
      archetype: archetypeStr,
      requirements: checks,
      canActivate: checks.every(c => c.met),
    };
  }

  /**
   * Resolve the school's current academic year across all pages of
   * `SCHOOL#${schoolId}#YEAR#` (since TERM and HOLIDAY rows share that prefix).
   */
  private async findCurrentAcademicYear(
    schoolId: string,
    context: RequestContext,
  ): Promise<{ yearId?: string; status?: string; startDate?: string } | null> {
    const client = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );
    const LIMIT = 100;
    const MAX_PAGES = 10;
    let exclusiveStartKey: Record<string, any> | undefined = undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.query<{ yearId?: string; status?: string }>(
        client,
        context.tenantId,
        `SCHOOL#${schoolId}#YEAR#`,
        'entityType = :et AND isCurrent = :true',
        { ':et': 'ACADEMIC_YEAR', ':true': true },
        undefined,
        LIMIT,
        exclusiveStartKey,
      );
      if (result.items.length > 0) {
        return result.items[0];
      }
      if (!result.lastEvaluatedKey) {
        return null;
      }
      exclusiveStartKey = JSON.parse(
        Buffer.from(result.lastEvaluatedKey, 'base64').toString(),
      );
    }
    this.logger.warn(
      `current_academic_year check hit MAX_PAGES=${MAX_PAGES} on school ${schoolId}; ` +
        `assuming no current AY.`,
    );
    return null;
  }

  /**
   * Count the resource backing an activation-requirement key.
   *
   * CF-08: paginates across DDB pages (since FilterExpression runs after Limit
   * on shared prefixes) and scopes `grading_periods` and `calendar_generated`
   * to the current academic year so counts match the planner checklist.
   */
  private async countRequirementResource(
    key: ActivationRequirementKey,
    schoolId: string,
    context: RequestContext,
    currentYear: { yearId?: string; status?: string; startDate?: string } | null,
  ): Promise<number> {
    const client = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );
    const LIMIT = 100;
    const MAX_PAGES = 10;
    const currentYearId = currentYear?.yearId;

    switch (key) {
      case 'academic_year_active': {
        let count = 0;
        let exclusiveStartKey: Record<string, any> | undefined = undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const result = await this.dynamoDBClient.query(
            client,
            context.tenantId,
            `SCHOOL#${schoolId}#YEAR#`,
            'entityType = :et AND #s = :st',
            { ':et': 'ACADEMIC_YEAR', ':st': 'active' },
            { '#s': 'status' },
            LIMIT,
            exclusiveStartKey,
          );
          count += result.items.length;
          if (!result.lastEvaluatedKey) break;
          exclusiveStartKey = JSON.parse(
            Buffer.from(result.lastEvaluatedKey, 'base64').toString(),
          );
        }
        return count;
      }
      case 'current_academic_year': {
        return currentYear ? 1 : 0;
      }
      case 'grading_periods': {
        if (!currentYearId) return 0;
        let count = 0;
        let exclusiveStartKey: Record<string, any> | undefined = undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const result = await this.dynamoDBClient.query<{ isActive?: boolean }>(
            client,
            context.tenantId,
            `SCHOOL#${schoolId}#YEAR#${currentYearId}#TERM#`,
            'entityType = :et',
            { ':et': 'TERM' },
            undefined,
            LIMIT,
            exclusiveStartKey,
          );
          count += result.items.filter((t) => t.isActive !== false).length;
          if (!result.lastEvaluatedKey) break;
          exclusiveStartKey = JSON.parse(
            Buffer.from(result.lastEvaluatedKey, 'base64').toString(),
          );
        }
        return count;
      }
      case 'bell_schedule': {
        const bells: BellSchedule[] = [];
        let exclusiveStartKey: Record<string, any> | undefined = undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const result = await this.dynamoDBClient.query<BellSchedule>(
            client,
            context.tenantId,
            `SCHOOL#${schoolId}#BELL#`,
            undefined,
            undefined,
            undefined,
            LIMIT,
            exclusiveStartKey,
          );
          bells.push(...result.items);
          if (!result.lastEvaluatedKey) break;
          exclusiveStartKey = JSON.parse(
            Buffer.from(result.lastEvaluatedKey, 'base64').toString(),
          );
        }
        const [school, config] = await Promise.all([
          this.dynamoDBClient.getItem<School>(client, context.tenantId, EntityKeyBuilder.school(schoolId)),
          this.dynamoDBClient.getItem<SchoolConfiguration>(client, context.tenantId, EntityKeyBuilder.schoolConfig(schoolId)),
        ]);
        // #1726 — a school set up ahead of its year is judged on the year's first day.
        const today = localIsoDate(await tenantTimeZone(this.dynamoDBClient, context));
        const on = currentYear?.startDate && currentYear.startDate > today ? currentYear.startDate : today;
        const gaps = uncoveredGrades(bells, school?.enabledGradeLevels ?? [], config?.schoolDays ?? [1, 2, 3, 4, 5], (b) => inEffectOn(on)(b) && (b.classPeriods?.length ?? 0) > 1);
        return bells.length > 0 && gaps.length === 0 ? 1 : 0;
      }
      case 'calendar_generated': {
        if (!currentYearId) return 0;
        let exclusiveStartKey: Record<string, any> | undefined = undefined;
        const DATE_LIMIT = 500;
        const DATE_MAX_PAGES = 20;
        for (let page = 0; page < DATE_MAX_PAGES; page++) {
          const result = await this.dynamoDBClient.query(
            client,
            context.tenantId,
            `SCHOOL#${schoolId}#DATE#`,
            'entityType = :et AND academicYearId = :ayId',
            { ':et': 'CALENDARDATE', ':ayId': currentYearId },
            undefined,
            DATE_LIMIT,
            exclusiveStartKey,
          );
          if (result.items.length > 0) return result.items.length;
          if (!result.lastEvaluatedKey) return 0;
          exclusiveStartKey = JSON.parse(
            Buffer.from(result.lastEvaluatedKey, 'base64').toString(),
          );
        }
        return 0;
      }
    }
  }

  /**
   * Get audit log for a school
   */
  async getAuditLog(
    schoolId: string,
    context: RequestContext,
    limit: number = 50,
    startDate?: string,
    endDate?: string,
    action?: string,
  ): Promise<PaginatedResult<AuditLogEntry>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Verify school exists
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId)
    );
    if (!school) {
      throw new NotFoundException('School not found');
    }

    // Build filter expression
    const filterParts = ['entityType = :et'];
    const exprValues: Record<string, any> = { ':et': 'AUDIT_LOG' };

    if (action) {
      filterParts.push('#action = :action');
      exprValues[':action'] = action;
    }
    if (startDate) {
      filterParts.push('changedAt >= :startDate');
      exprValues[':startDate'] = startDate;
    }
    if (endDate) {
      filterParts.push('changedAt <= :endDate');
      exprValues[':endDate'] = endDate;
    }

    const names: Record<string, string> = {};
    if (action) {
      names['#action'] = 'action';
    }

    return this.dynamoDBClient.queryFilled<AuditLogEntry>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#AUDIT#`,
      {
        filterExpression: filterParts.join(' AND '),
        expressionAttributeValues: exprValues,
        expressionAttributeNames: Object.keys(names).length > 0 ? names : undefined,
        limit,
      },
    );
  }

  /**
   * Delete a school.
   *
   * R4B-8 — a `setup` school is purged completely (`SchoolPurgeService`): a
   * dry run unless the caller passes `dryRun=false`, so a bare DELETE only
   * reports what would go. Any other status keeps the old behaviour (active /
   * suspended → inactive; inactive / closed → 400), and asking for a purge
   * (`dryRun` given) of a school not in `setup` is refused.
   */
  async deleteSchool(
    schoolId: string,
    context: RequestContext,
    dryRun?: boolean,
  ): Promise<SchoolPurgeResponseDto | void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId)
    );

    if (!school) {
      throw new NotFoundException('School not found');
    }

    const currentStatus = school.status || 'setup';

    if (currentStatus === 'archived') {
      throw schoolArchivedError();
    }

    if (currentStatus === 'setup') {
      if (!this.schoolPurge) {
        throw new InternalServerErrorException('School purge is not wired');
      }
      const result = await this.schoolPurge.purge(schoolId, dryRun ?? true, context);
      if (!result.dryRun) {
        this.eventsService.publishSchoolUpdated(
          context.tenantId,
          schoolId,
          ['deleted']
        ).catch(err => this.logger.error('Failed to publish SchoolDeleted event', err));
      }
      return result;
    }

    if (dryRun !== undefined) {
      throw new ConflictException({
        code: 'SCHOOL_PURGE_REQUIRES_SETUP',
        message: `Only a school in setup can be purged; this school is ${currentStatus}`,
      });
    }

    if (currentStatus === 'inactive' || currentStatus === 'closed') {
      throw new BadRequestException(`School is already ${currentStatus} and cannot be deleted`);
    }

    // Soft-delete: transition active/suspended → inactive
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      'SET #status = :status, #updatedAt = :updatedAt, #updatedBy = :updatedBy, #version = #version + :inc',
      {
        ':status': 'inactive',
        ':updatedAt': new Date().toISOString(),
        ':updatedBy': context.userId,
        ':inc': 1,
        ':currentVersion': school.version || 0,
      },
      '#version = :currentVersion',
      { '#status': 'status', '#updatedAt': 'updatedAt', '#updatedBy': 'updatedBy', '#version': 'version' }
    );

    this.logger.log(`School soft-deleted (${currentStatus} → inactive): ${schoolId}`);

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'SCHOOL',
      targetEntityId: schoolId,
      action: 'status_change',
      changes: [{ field: 'status', oldValue: currentStatus, newValue: 'inactive' }],
      reason: 'school deleted',
    });

    this.eventsService.publishSchoolUpdated(
      context.tenantId,
      schoolId,
      ['status', 'deleted']
    ).catch(err => this.logger.error('Failed to publish SchoolUpdated event', err));
  }

  // toSchoolResponse private method removed in Sprint A.22 — replaced by the
  // module-level pure function `schoolEntityToDto` (see top of this file).

  // ============================================
  // Configuration Methods
  // ============================================

  /**
   * Get school configuration.
   *
   * Returns 404 when no config row exists. Previously this would
   * lazy-create a row from DEFAULT_SCHOOL_CONFIG (US-shape: en-US,
   * America/New_York, A-F grading, Mon-Fri week), which silently produced
   * orphan US-defaults rows for any caller hitting the endpoint with a
   * non-existent schoolId — e.g. stale URLs to deleted schools, hand-
   * crafted requests, or a frontend page that loads before its parent
   * school resource resolves. The grade-level-audit found 2 such orphan
   * rows in dev-pabson-primary alone.
   *
   * The config row is ALWAYS created eagerly by `createSchool` with the
   * country-merged defaults (see line ~298). So a real school always has
   * a real config. A 404 here means the schoolId doesn't correspond to
   * an existing school — the caller should not silently get sensible-
   * looking defaults that mask the missing parent resource.
   */
  async getConfiguration(
    schoolId: string,
    context: RequestContext
  ): Promise<SchoolConfigResponseDto> {
    // #484 — same scope as the school record it belongs to.
    await this.assertSchoolReadable(schoolId, context);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const config = await this.dynamoDBClient.getItem<SchoolConfiguration>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolConfig(schoolId)
    );

    if (!config) {
      throw new NotFoundException(
        `School configuration not found for schoolId=${schoolId}. ` +
          `Configurations are created eagerly with the school via POST /api/schools; ` +
          `a 404 here indicates the school does not exist in this tenant.`,
      );
    }

    // S0.4: also fetch the School entity to surface calendarSystem on the
    // configuration response. Two reads in the same tenant partition is
    // negligible cost vs. forcing every UI consumer to make two requests.
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
    );

    return this.toConfigResponse(config, school, await this.todayFor(config, context));
  }

  /**
   * Update school configuration
   */
  async updateConfiguration(
    schoolId: string,
    updateDto: UpdateSchoolConfigDto,
    context: RequestContext
  ): Promise<SchoolConfigResponseDto> {
    return onRecordAsRead(() => this.updateConfigurationOnce(schoolId, updateDto, context));
  }

  private async updateConfigurationOnce(
    schoolId: string,
    dto: UpdateSchoolConfigDto,
    context: RequestContext
  ): Promise<SchoolConfigResponseDto> {
    const { expectedVersion, schoolDaysFrom, ...updateDto } = dto;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    if (context.globalRole !== 'TenantAdmin') {
      await this.assertPrincipalConfigEdit(client, schoolId, { ...updateDto, schoolDaysFrom }, context);
    }

    // The config row is created eagerly by createSchool with country-merged
    // defaults. If we can't read it here, either (a) the school doesn't
    // exist or (b) the schoolId is wrong. Either case is operator error,
    // not a recoverable "let me lazy-create defaults" situation — the old
    // lazy-create silently produced US-defaults orphan rows.
    let config = await this.dynamoDBClient.getItem<SchoolConfiguration>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolConfig(schoolId),
      true,
    );

    if (!config) {
      throw new NotFoundException(
        `School configuration not found for schoolId=${schoolId}. ` +
          `Cannot update a configuration that does not exist.`,
      );
    }

    assertVersionRead(expectedVersion, config);

    // S0.4: fetch the School row once for calendarSystem so both response
    // paths in this method (no-op fast-path and post-update) surface it.
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
    );

    // Field governance: config fields locked during active academic year.
    // #1694 — school hours are not: they only bound the bells checked against
    // them, so a school that finds its real day after opening the year can
    // correct them, provided no live bell is left outside.
    const CONFIG_LOCKED_FIELDS = ['gradingScale', 'schoolDays', 'periodDuration', 'academicCalendarType'];
    if (schoolDaysFrom !== undefined) await this.assertWeekChangeStart(schoolDaysFrom, updateDto.schoolDays, context);
    const lockedFieldsInUpdate = CONFIG_LOCKED_FIELDS.filter(
      (f) => (updateDto as any)[f] !== undefined && !(f === 'schoolDays' && schoolDaysFrom !== undefined),
    );
    const forceOverride = (updateDto as any).forceOverride === true;
    const overrideReason = (updateDto as any).overrideReason as string | undefined;

    if (lockedFieldsInUpdate.length > 0) {
      const academicYears = await this.dynamoDBClient.firstMatch(client, context.tenantId, `SCHOOL#${schoolId}#YEAR#`, {
        filterExpression: 'entityType = :et AND #s = :active',
        expressionAttributeValues: { ':et': 'ACADEMIC_YEAR', ':active': 'active' },
        expressionAttributeNames: { '#s': 'status' },
      });
      const hasActiveYear = academicYears !== undefined;

      if (hasActiveYear) {
        if (!forceOverride) {
          throw new BadRequestException(getLockedFieldsMessage(lockedFieldsInUpdate));
        }
        if (!overrideReason) {
          throw new BadRequestException('Override reason is required when force-overriding locked fields');
        }
        this.logger.warn(`FORCE OVERRIDE CONFIG: User ${context.userId} overriding locked config fields [${lockedFieldsInUpdate.join(', ')}] on school ${schoolId}. Reason: ${overrideReason}`);
      }
    }

    if (updateDto.startTime !== undefined || updateDto.endTime !== undefined) {
      await this.assertSchoolHoursChange(client, schoolId, config, updateDto, context);
    }

    const weekChange = schoolDaysFrom === undefined
      ? undefined
      : await this.changeSchoolWeek(client, schoolId, config, updateDto.schoolDays!, schoolDaysFrom, context);
    if (weekChange) config = weekChange.claimed;

    // A week written without a date starts tomorrow: days already gone are
    // written down first, so they are never read under the new week.
    if (schoolDaysFrom === undefined && updateDto.schoolDays) {
      await this.keepPastDays(client, schoolId, config, updateDto.schoolDays, context);
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    // Use expression attribute names for all fields to avoid DynamoDB reserved keyword issues
    const simpleFields = [
      'academicCalendarType', 'attendanceRequired', 'attendancePolicy', 'startTime', 'endTime',
      'periodDuration', 'notificationsEnabled', 'emailNotifications', 'smsNotifications',
      'attendanceBacklogDays', 'attendanceCounting', 'staffEmailDomain',
    ];

    for (const field of simpleFields) {
      if (updateDto[field as keyof UpdateSchoolConfigDto] !== undefined) {
        updates.push(`#${field} = :${field}`);
        values[`:${field}`] = updateDto[field as keyof UpdateSchoolConfigDto];
        names[`#${field}`] = field;
      }
    }

    if (updateDto.schoolDays) {
      updates.push('#schoolDays = :schoolDays');
      values[':schoolDays'] = updateDto.schoolDays;
      names['#schoolDays'] = 'schoolDays';
    }
    // A week written without a date (no year open) replaces any change to come.
    const dropChange = schoolDaysFrom === undefined && !!updateDto.schoolDays && !!config.schoolDaysChange;

    if (updateDto.gradingScale) {
      updates.push('#gradingScale = :gradingScale');
      values[':gradingScale'] = updateDto.gradingScale;
      names['#gradingScale'] = 'gradingScale';
    }

    if (updateDto.features) {
      updates.push('#features = :features');
      values[':features'] = { ...config!.features, ...updateDto.features };
      names['#features'] = 'features';
    }

    // Sprint E.0.2 — municipalityConfig (per-school municipality binding).
    // Whole-object replacement rather than merge: it's a small nested
    // object owned by the school admin; partial updates risk leaving
    // half-stale fields (e.g., municipalityId rebound but logo not
    // refreshed). PATCH callers send the complete object.
    if (updateDto.municipalityConfig !== undefined) {
      updates.push('#municipalityConfig = :municipalityConfig');
      values[':municipalityConfig'] = updateDto.municipalityConfig;
      names['#municipalityConfig'] = 'municipalityConfig';
    }

    if (weekChange?.record) {
      updates.push('#schoolDaysChange = :schoolDaysChange');
      values[':schoolDaysChange'] = weekChange.record;
      names['#schoolDaysChange'] = 'schoolDaysChange';
    }

    if (updates.length === 0) {
      return this.toConfigResponse(config!, school, await this.todayFor(config!, context));
    }

    updates.push('#updatedAt = :updatedAt', '#updatedBy = :updatedBy', '#version = if_not_exists(#version, :zero) + :inc');
    // A week change is finished against its own claim, so an unrelated edit
    // made while the days were being written cannot strand it.
    const guard = weekChange
      ? { condition: '#weekChange.#startedAt = :startedAt', values: { ':startedAt': weekChange.startedAt } }
      : versionGuard(config);
    const removals: string[] = [];
    if (dropChange) {
      removals.push('#schoolDaysChange');
      names['#schoolDaysChange'] = 'schoolDaysChange';
    }
    if (weekChange) {
      removals.push('#weekChange');
      Object.assign(names, { '#weekChange': 'weekChange', '#startedAt': 'startedAt' });
      if (!weekChange.record) {
        removals.push('#schoolDaysChange');
        names['#schoolDaysChange'] = 'schoolDaysChange';
      }
    }
    Object.assign(values, { ':zero': 0, ':inc': 1, ...guard.values });
    names['#version'] = 'version';
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    names['#updatedAt'] = 'updatedAt';
    names['#updatedBy'] = 'updatedBy';

    const updatedConfig = await this.dynamoDBClient.updateItem<SchoolConfiguration>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolConfig(schoolId),
      `SET ${updates.join(', ')}${removals.length ? ` REMOVE ${removals.join(', ')}` : ''}`,
      values,
      guard.condition,
      names
    );

    this.logger.log(`School configuration updated: ${schoolId}`);

    // S0.8: route audit emission through AuditedWriteService. Only emit
    // when something actually changed — a no-op update (all fields equal)
    // should not produce an audit row.
    const configChanges = computeFieldChanges(config as Record<string, any>, updateDto as Record<string, any>);
    if (weekChange) configChanges.push({ field: 'schoolDaysFrom', oldValue: null, newValue: schoolDaysFrom });
    if (configChanges.length > 0) {
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'CONFIG',
        targetEntityId: schoolId,
        action: 'update',
        changes: configChanges,
        reason: overrideReason,
        severity: forceOverride || weekChange ? 'high' : 'normal',
      });
    }

    return this.toConfigResponse(updatedConfig, school, await this.todayFor(updatedConfig, context));
  }

  private async todayFor(config: SchoolConfiguration, context: RequestContext): Promise<string | undefined> {
    return config.schoolDaysChange ? localIsoDate(await tenantTimeZone(this.dynamoDBClient, context)) : undefined;
  }

  private async assertWeekChangeStart(
    from: string,
    schoolDays: readonly number[] | undefined,
    context: RequestContext,
  ): Promise<void> {
    if (!schoolDays?.length) {
      throw new BadRequestException({
        code: 'SCHOOL_DAYS_REQUIRED',
        message: 'Choose at least one school day for the new week',
      });
    }
    const today = localIsoDate(await tenantTimeZone(this.dynamoDBClient, context));
    const latest = addDays(today, WEEK_CHANGE_MAX_DAYS_AHEAD);
    const real = !Number.isNaN(Date.parse(`${from}T00:00:00Z`)) && addDays(from, 0) === from;
    if (!real || from <= today || from > latest) {
      throw new BadRequestException({
        code: 'SCHOOL_DAYS_FROM_INVALID',
        message: `The new school week must start after today and no later than ${latest}`,
        meta: { earliest: addDays(today, 1), latest },
      });
    }
  }

  /** The stored week, else the one every reader falls back to. */
  private async weekInForce(
    client: DynamoDBDocumentClient,
    schoolId: string,
    config: SchoolConfiguration,
    context: RequestContext,
  ): Promise<readonly number[]> {
    return config.schoolDays?.length
      ? config.schoolDays
      : (await resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId)).map((d) => DAY_NAMES.indexOf(d));
  }

  private async keepPastDays(
    client: DynamoDBDocumentClient,
    schoolId: string,
    config: SchoolConfiguration,
    next: readonly number[],
    context: RequestContext,
  ): Promise<void> {
    const current = await this.weekInForce(client, schoolId, config, context);
    if (sameWeek(current, next)) return;
    const from = addDays(localIsoDate(await tenantTimeZone(this.dynamoDBClient, context)), 1);
    await applyWeekChange(this.dynamoDBClient, client, { schoolId, from, previous: [current], next }, context);
  }

  /**
   * Claims the change on the configuration row, then writes the days. The
   * stored week stays as it was until the caller saves the new one, so a
   * change that stops halfway recounts nothing and can simply be sent again.
   * A change whose date has not come is taken back first, so it can be
   * changed or withdrawn. Undefined when there is nothing to change.
   */
  private async changeSchoolWeek(
    client: DynamoDBDocumentClient,
    schoolId: string,
    config: SchoolConfiguration,
    next: readonly number[],
    from: string,
    context: RequestContext,
  ): Promise<ClaimedWeekChange | undefined> {
    const current = await this.weekInForce(client, schoolId, config, context);
    const pending = config.weekChange;
    const today = localIsoDate(await tenantTimeZone(this.dynamoDBClient, context));
    const ahead = config.schoolDaysChange && config.schoolDaysChange.from > today ? config.schoolDaysChange : undefined;
    if (!pending && sameWeek(current, next) && (!ahead || ahead.from === from)) return undefined;
    if (pending && Date.now() - Date.parse(pending.startedAt) < WEEK_CHANGE_STALE_MS) {
      throw new ConflictException({
        code: 'SCHOOL_WEEK_CHANGE_IN_PROGRESS',
        message: 'The school days are already being changed. Try again in a minute.',
      });
    }
    // Days a halfway save or a change still ahead may have moved go back first,
    // from the earliest of them; a day that has begun is never rewritten.
    const tomorrow = addDays(today, 1);
    const stale = pending ? [pending.schoolDays, ...(pending.earlierWeeks ?? [])] : [];
    const [takeBack] = [ahead?.from, pending && (pending.from > tomorrow ? pending.from : tomorrow)]
      .filter((d): d is string => !!d)
      .sort();
    const held: readonly number[] = ahead ? ahead.previousSchoolDays : current;
    const startedAt = new Date().toISOString();
    const guard = versionGuard(config);
    const claim = {
      from: takeBack && takeBack < from ? takeBack : from,
      schoolDays: [...next],
      ...(stale.length > 0 && { earlierWeeks: stale }),
      startedAt,
    };
    const claimed = await this.dynamoDBClient.updateItem<SchoolConfiguration>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolConfig(schoolId),
      'SET #weekChange = :change, #version = if_not_exists(#version, :zero) + :inc',
      { ':change': claim, ':zero': 0, ':inc': 1, ...guard.values },
      guard.condition,
      { '#weekChange': 'weekChange', '#version': 'version' },
    );
    if (takeBack) {
      await applyWeekChange(this.dynamoDBClient, client, { schoolId, from: takeBack, previous: [held, current, ...stale], next: held }, context);
    }
    const changes = !sameWeek(held, next);
    if (changes) {
      const previous = [held, current, ...stale];
      const { daysWritten, daysMoved } = await applyWeekChange(this.dynamoDBClient, client, { schoolId, from, previous, next }, context);
      this.logger.log(`School week changed from ${from}: school=${schoolId} daysWritten=${daysWritten} daysMoved=${daysMoved}`);
    }
    return { claimed, startedAt, record: changes ? { from, previousSchoolDays: [...held] } : undefined };
  }

  // `createDefaultConfig` was removed as part of grade-level-fix/T4 / F-CONFIG-1a.
  // It was the source of orphan US-defaults SchoolConfiguration rows: when
  // `getConfiguration` or `updateConfiguration` was called for a schoolId
  // with no config row, the method silently wrote DEFAULT_SCHOOL_CONFIG
  // (US-shape — en-US / America/New_York / A-F grading / Mon-Fri week)
  // without consulting the school's country or the tenant's archetype.
  // SchoolConfiguration rows are now created ONLY by `createSchool` with
  // country-merged defaults (see `getDefaultConfigForCountry` at ~line 144).
  // Any caller hitting an unknown schoolId gets a 404 — no orphan side-effect.

  /**
   * #1694 — new school hours must run forward (start before end), and a
   * narrowing may not leave a live school-wide bell outside them. Widening
   * never strands a bell, so it skips the read.
   */
  private async assertSchoolHoursChange(
    client: DynamoDBDocumentClient,
    schoolId: string,
    config: SchoolConfiguration,
    updateDto: UpdateSchoolConfigDto,
    context: RequestContext,
  ): Promise<void> {
    const oldStart = config.startTime || '08:00';
    const oldEnd = config.endTime || '15:30';
    const startTime = updateDto.startTime ?? oldStart;
    const endTime = updateDto.endTime ?? oldEnd;
    if (toMinutes(startTime) >= toMinutes(endTime)) {
      throw new BadRequestException({
        code: 'SCHOOL_HOURS_INVALID',
        message: `The school's start time ${startTime} must be before its end time ${endTime}`,
      });
    }
    const narrows = toMinutes(startTime) > toMinutes(oldStart) || toMinutes(endTime) < toMinutes(oldEnd);
    if (!narrows) return;
    const stranded = await this.bellScheduleService.bellsOutsideSchoolHours(client, schoolId, { startTime, endTime }, context);
    if (stranded.length > 0) {
      throw new ConflictException({
        code: 'SCHOOL_HOURS_EXCLUDE_BELL',
        message: `${stranded.map((b) => b.bellScheduleName).join(', ')} would fall outside ${startTime}–${endTime}. Change those bells first.`,
        meta: { bellSchedules: stranded },
      });
    }
  }

  /**
   * #1628 R4B-4: outside TenantAdmin, only the school's Principal may change
   * the configuration, and only `attendanceBacklogDays`.
   */
  private async assertPrincipalConfigEdit(
    client: DynamoDBDocumentClient,
    schoolId: string,
    updateDto: UpdateSchoolConfigDto,
    context: RequestContext,
  ): Promise<void> {
    const sent = Object.entries(updateDto).filter(([, v]) => v !== undefined).map(([k]) => k);
    const adminOnly = sent.filter((k) => !PRINCIPAL_CONFIG_FIELDS.has(k));
    if (adminOnly.length > 0) {
      throw new ForbiddenException({
        code: 'CONFIG_FIELD_ADMIN_ONLY',
        message: `Only an organization admin can change: ${adminOnly.join(', ')}`,
      });
    }
    const grant = await this.dynamoDBClient.getItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(context.userId, schoolId),
    );
    const live = grant && grant.isActive !== false && (!grant.expiresAt || new Date(grant.expiresAt) > new Date());
    if (!live || !effectiveSchoolRoles(grant).includes('Principal')) {
      throw new ForbiddenException({
        code: 'CONFIG_EDIT_FORBIDDEN',
        message: "Only an organization admin or the school's principal can change the school configuration",
      });
    }
  }

  private toConfigResponse(
    config: SchoolConfiguration,
    school?: Pick<School, 'calendarSystem'> | null,
    today?: string,
  ): SchoolConfigResponseDto {
    // Until its date, a change is something to come: the school runs as before.
    const change = config.schoolDaysChange;
    const ahead = change && today && change.from > today ? change : undefined;
    return {
      schoolId: config.schoolId,
      ...(config.version !== undefined && { version: config.version }),
      // S0.4: surface the school's calendarSystem on the configuration
      // response. Lives on the School entity, not on SchoolConfiguration —
      // we read-through so frontend DateInput consumers can route to the
      // right picker from a single config GET.
      calendarSystem: school?.calendarSystem,
      // S0.2: academicCalendarType removed from configuration response —
      // AcademicYear.calendarType is authoritative. Legacy rows in DDB
      // may still carry the field; we simply stop surfacing it.
      gradingScale: config.gradingScale,
      attendanceRequired: config.attendanceRequired,
      // Resolved per-school attendance policy (may be undefined for legacy rows).
      // Coerce legacy stored values (daily/period/both) to the current enum.
      attendancePolicy: coerceAttendancePolicy(config.attendancePolicy),
      schoolDays: ahead ? ahead.previousSchoolDays : config.schoolDays,
      ...(ahead && { schoolDaysChange: { from: ahead.from, schoolDays: config.schoolDays } }),
      schoolDaysFromMaxDaysAhead: WEEK_CHANGE_MAX_DAYS_AHEAD,
      startTime: config.startTime,
      endTime: config.endTime,
      periodDuration: config.periodDuration,
      notificationsEnabled: config.notificationsEnabled,
      emailNotifications: config.emailNotifications,
      smsNotifications: config.smsNotifications,
      features: config.features,
      // Sprint E.0.2 — surface per-school municipality binding when set.
      municipalityConfig: config.municipalityConfig,
      attendanceBacklogDays: config.attendanceBacklogDays ?? DEFAULT_ATTENDANCE_BACKLOG_DAYS,
      ...(config.staffEmailDomain && { staffEmailDomain: config.staffEmailDomain }),
      ...(config.attendanceCounting && { attendanceCounting: config.attendanceCounting }),
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    };
  }

  // ============================================
  // Department Methods
  // ============================================

  /**
   * Create department
   */
  async createDepartment(
    schoolId: string,
    createDto: CreateDepartmentDto,
    context: RequestContext
  ): Promise<DepartmentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Check for duplicate department code within the school
    const existingDepts = await this.dynamoDBClient.query<Department>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#`,
      'entityType = :entityType',
      { ':entityType': 'DEPARTMENT' }
    );

    const duplicateDept = existingDepts.items.find(
      d => d.code?.toUpperCase() === createDto.code?.toUpperCase()
    );

    if (duplicateDept) {
      throw new ConflictException('A department with this code already exists in this school');
    }

    const now = new Date().toISOString();
    const departmentId = uuid();

    const department = createDepartmentEntity(
      context.tenantId,
      schoolId,
      departmentId,
      {
        code: createDto.code.toUpperCase(),
        name: createDto.name,
        description: createDto.description,
        academicSubjects: createDto.academicSubjects,
        headUserId: createDto.headUserId,
        isActive: true,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    await this.dynamoDBClient.putItem(client, department);

    this.logger.log(`Department created: ${department.name} (${departmentId}) for school ${schoolId}`);

    return this.toDepartmentResponse(department);
  }

  /**
   * Get department by ID
   */
  async getDepartment(
    schoolId: string,
    departmentId: string,
    context: RequestContext
  ): Promise<DepartmentResponseDto> {
    await this.assertSchoolReadable(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const department = await this.dynamoDBClient.getItem<Department>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#${departmentId}`
    );

    if (!department) {
      throw new NotFoundException('Department not found');
    }

    return this.toDepartmentResponse(department);
  }

  /**
   * List departments for a school
   */
  async listDepartments(
    schoolId: string,
    context: RequestContext,
    limit: number = 50
  ): Promise<PaginatedResult<DepartmentResponseDto>> {
    await this.assertSchoolReadable(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.queryFilled<Department>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#`,
      {
        filterExpression: 'entityType = :entityType',
        expressionAttributeValues: { ':entityType': 'DEPARTMENT' },
        limit,
      },
    );

    return { ...result, items: result.items.map(d => this.toDepartmentResponse(d)) };
  }

  /**
   * Update department
   */
  async updateDepartment(
    schoolId: string,
    departmentId: string,
    updateDto: UpdateDepartmentDto,
    context: RequestContext
  ): Promise<DepartmentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const department = await this.dynamoDBClient.getItem<Department>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#${departmentId}`
    );

    if (!department) {
      throw new NotFoundException('Department not found');
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};

    if (updateDto.name) {
      updates.push('#name = :name');
      values[':name'] = updateDto.name;
    }
    if (updateDto.description !== undefined) {
      updates.push('description = :description');
      values[':description'] = updateDto.description;
    }
    if (updateDto.academicSubjects !== undefined) {
      updates.push('academicSubjects = :academicSubjects');
      values[':academicSubjects'] = updateDto.academicSubjects;
    }
    if (updateDto.headUserId !== undefined) {
      updates.push('headUserId = :headUserId');
      values[':headUserId'] = updateDto.headUserId;
    }
    if (updateDto.isActive !== undefined) {
      updates.push('isActive = :isActive');
      values[':isActive'] = updateDto.isActive;
    }

    if (updates.length === 0) {
      return this.toDepartmentResponse(department);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;

    const updatedDepartment = await this.dynamoDBClient.updateItem<Department>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#${departmentId}`,
      `SET ${updates.join(', ')}`,
      values,
      undefined,
      updateDto.name ? { '#name': 'name' } : undefined
    );

    this.logger.log(`Department updated: ${departmentId}`);

    return this.toDepartmentResponse(updatedDepartment);
  }

  /**
   * Delete department (soft delete)
   */
  async deleteDepartment(
    schoolId: string,
    departmentId: string,
    context: RequestContext
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const department = await this.dynamoDBClient.getItem<Department>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#${departmentId}`
    );

    if (!department) {
      throw new NotFoundException('Department not found');
    }

    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#DEPT#${departmentId}`,
      'SET isActive = :isActive, updatedAt = :updatedAt',
      {
        ':isActive': false,
        ':updatedAt': new Date().toISOString(),
      }
    );

    this.logger.log(`Department deleted (soft): ${departmentId}`);
  }

  private toDepartmentResponse(department: Department): DepartmentResponseDto {
    return {
      departmentId: department.departmentId,
      schoolId: department.schoolId,
      code: department.code,
      name: department.name,
      description: department.description,
      ...(department.academicSubjects?.length && { academicSubjects: department.academicSubjects }),
      headUserId: department.headUserId,
      headName: department.headName,
      isActive: department.isActive,
      teacherCount: department.teacherCount,
      courseCount: department.courseCount,
      createdAt: department.createdAt,
      updatedAt: department.updatedAt,
    };
  }
}
