import {
  Injectable, Logger, NotFoundException, ConflictException, BadRequestException, ServiceUnavailableException,
} from '@nestjs/common';
import { financeFlagOn } from '../common/flags/finance-flags';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { buildAuditPut, pickAuditFields } from '../common/entities/finance-ledger-audit.entity';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import {
  FeeStructureEntity,
  createFeeStructureEntity,
} from '../common/entities/fee-structure.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { feeStructureEntityToDto } from '../common/mappers/fee-structure.mapper';
import { FinanceErrors } from '../common/errors/finance-errors';
import { feeStructureIdentityKey, type FeeStructureIdentityFields } from './fee-structure-identity';
import { buildFeeFamilies, type FeeFamilies } from './fee-families';
import { normalizeFeeName } from './fee-structure-identity';
import { summarizeFeeUsage } from './fee-usage';
import { billedThrough, pendingPrice, scheduledPriceOn, type ScheduledPrice } from './price-schedule';
import type { ProRateYear } from '../common/services/pro-rate.service';
import { sameYear } from './fee-billable';
import { feeCleanupReport, findPossibleDuplicates, type FeeCleanupReport, type PossibleDuplicate } from './fee-reports';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import { localIsoDate, VERSION_CONFLICT } from '@app/common-utils';
import { AuditLoggerService, AuditAction } from '@app/logger';
import { ORDERED_GRADES } from '@aibrains/shared-types';
import type {
  FeeStructure, CreateFeeStructureDto, UpdateFeeStructureDto, FeeStructureUsageResponse, FeeStructureImportDto, FeeStructureImportResultDto,
} from '@aibrains/shared-types';
import { checkFeeRows, feeStructureImportResult } from './fee-structure-import';
import { resolveTenantCurrency } from '../common/utils/tenant-currency';

/**
 * Resolve the array of grade codes a fee structure can be assigned to for
 * this school. Mirrors the frontend `useSchoolEnabledGradeOptions` and
 * `deriveSchoolGradeCodes` chain:
 *   1. Non-empty `enabledGradeLevels` → use it
 *   2. Else `gradeRange` → slice of `ORDERED_GRADES`
 *   3. Else (no school context) → null = no validation possible, skip
 *
 * Returns null instead of `[...ORDERED_GRADES]` for the unknown-school case
 * so the caller can distinguish "school missing context" from "school
 * configured for the full catalog" — only the former should be a silent
 * pass; the latter is what callers actually want to validate against.
 */
function resolveValidGradeCodes(school: {
  gradeRange?: { start: string; end: string };
  enabledGradeLevels?: string[];
} | null): string[] | null {
  if (!school) return null;
  if (Array.isArray(school.enabledGradeLevels) && school.enabledGradeLevels.length > 0) {
    return school.enabledGradeLevels.map(String);
  }
  if (school.gradeRange) {
    const startIdx = ORDERED_GRADES.indexOf(
      school.gradeRange.start as typeof ORDERED_GRADES[number],
    );
    const endIdx = ORDERED_GRADES.indexOf(
      school.gradeRange.end as typeof ORDERED_GRADES[number],
    );
    if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
      return ORDERED_GRADES.slice(startIdx, endIdx + 1) as unknown as string[];
    }
  }
  return null;
}

/** Fields that trigger version creation instead of in-place mutation */
const FINANCIAL_FIELDS = ['amount', 'taxRate', 'taxType'];

/**
 * Fields in `feeStructureIdentityKey` that an update can change. Changing one
 * on an active fee can make it a copy of another active fee.
 */
const IDENTITY_FIELDS = [
  'name', 'amount', 'frequency', 'gradeLevels', 'enrollmentTypes', 'autoApplyOnEnrollment',
  'taxRate', 'taxType', 'effectiveFrom', 'effectiveTo',
];

/**
 * Unset, null and '' are the same; arrays compare in order, objects by content
 * whatever their key order (DynamoDB doesn't keep map key order).
 */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return null;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as object).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

function notCurrent(feeStructureId: string, message: string): ConflictException {
  return new ConflictException({ code: FinanceErrors.FEE_STRUCTURE_NOT_CURRENT, message, feeStructureId });
}

function pricePending(feeStructureId: string, pending: ScheduledPrice): ConflictException {
  return new ConflictException({
    code: FinanceErrors.FEE_PRICE_CHANGE_PENDING,
    message: `A new price from ${pending.effectiveFrom} is already waiting. Cancel it (delete version ${pending.feeStructureId}) before changing the price again.`,
    feeStructureId,
    pendingFeeStructureId: pending.feeStructureId,
    effectiveFrom: pending.effectiveFrom,
  });
}

function isConditionalCancel(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string } | undefined> };
  return e?.name === 'TransactionCanceledException'
    && (e.CancellationReasons ?? []).some((r) => r?.Code === 'ConditionalCheckFailed');
}

/** Page size and page cap for reading a school year's whole fee catalog. */
const CATALOG_PAGE_SIZE = 200;
const CATALOG_MAX_PAGES = 50;

const USAGE_CACHE_TTL_MS = 60_000;
const USAGE_CACHE_MAX_ENTRIES = 200;

@Injectable()
export class FeeStructuresService {
  private readonly logger = new Logger(FeeStructuresService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');
  usageLimits = { pageSize: 500, maxInvoices: 10_000, maxPages: 40, timeBudgetMs: 15_000 };
  private readonly usageCache = new Map<string, { value: FeeStructureUsageResponse; at: number }>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: FinanceEventsService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async create(
    schoolId: string,
    dto: CreateFeeStructureDto,
    context: RequestContext,
  ): Promise<FeeStructure> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Validate school exists
    const schoolExists = await this.identityClient.validateSchoolExists(schoolId, context);
    if (!schoolExists) {
      throw new NotFoundException(`School ${schoolId} not found`);
    }

    const currency = await resolveTenantCurrency(this.identityClient, dto.currency, context);

    // P3.4: Soft-warn (NOT block) on grade levels outside the school's
    // configured set. The validator now prefers `enabledGradeLevels`
    // (Phase 1) and falls back to `gradeRange` slice for legacy rows —
    // same resolution chain as the frontend `useSchoolEnabledGradeOptions`
    // hook. Hard-block was rejected because narrowing `enabledGradeLevels`
    // (e.g., dropping Grade 11/12) on a school that already has fee
    // structures for those grades would silently break fee creation; the
    // operator should be free to set up future fees for those grades
    // anyway, but we log so an audit-after-the-fact can surface drift.
    if (dto.gradeLevels && dto.gradeLevels.length > 0) {
      const schoolDetails = await this.identityClient.getSchoolDetails(schoolId, context);
      // P3.4 review: `validateSchoolExists` above already confirmed the
      // school is present, so a null here CANNOT be a 404 — it's a
      // transport / 5xx / parse failure swallowed by identityClient's
      // catch-all. Emit a distinct warn so ops sees the silent miss
      // rather than treating it as "school has no configured grades".
      // Save still proceeds — per P3.4 soft-warn design, a transient
      // identity outage should not block fee creation.
      if (schoolDetails === null) {
        this.logger.warn(
          `Fee structure "${dto.name}" for school ${schoolId}: getSchoolDetails returned null AFTER validateSchoolExists succeeded — likely identity transport/5xx. Skipping grade-level validation; save will proceed. (Distinct from the "no configured grades" path which still runs resolveValidGradeCodes.)`,
        );
      } else {
        const validGrades = resolveValidGradeCodes(schoolDetails);
        if (validGrades) {
          const invalidGrades = dto.gradeLevels.filter((g) => !validGrades.includes(g));
          if (invalidGrades.length > 0) {
            this.logger.warn(
              `Fee structure "${dto.name}" for school ${schoolId} references grade levels outside the school's configured set: ${invalidGrades.join(', ')}. Configured codes: ${validGrades.join(', ')}. Save will proceed (soft-warn per P3.4 design).`,
            );
          }
        }
      }
    }

    await this.assertPriceShape(dto, context);
    await this.assertNoActiveCopy(schoolId, { ...dto, schoolId }, null, context);

    const entity = createFeeStructureEntity(context.tenantId, schoolId, { ...dto, currency }, context.userId);
    await this.writeNew(client, schoolId, entity, context);
    return feeStructureEntityToDto(entity);
  }

  /** A fee has a price above zero, or none at all and is billed by hand, once per label. */
  private async assertPriceShape(dto: CreateFeeStructureDto, context: RequestContext): Promise<void> {
    const invalid = (message: string) => new BadRequestException({ code: FinanceErrors.VARYING_FEE_INVALID, message });
    if (!dto.amountVaries) {
      if (!(dto.amount > 0)) throw invalid('Enter an amount above zero.');
      return;
    }
    if (!(await financeFlagOn('finVaryingFees', context.tenantId))) throw invalid('Fees with no set price are switched off.');
    if (dto.amount !== 0) throw invalid('A fee with no set price is saved without an amount.');
    if (dto.frequency !== 'one_time') throw invalid('A fee with no set price is billed when needed, not on a schedule.');
    if (dto.autoApplyOnEnrollment || dto.proRateOnMidTermEntry) {
      throw invalid('A fee with no set price cannot be billed automatically or pro-rated.');
    }
  }

  /** Writes a new fee with its audit row, then announces it. */
  private async writeNew(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    entity: FeeStructureEntity,
    context: RequestContext,
  ): Promise<void> {
    await this.dynamoDBClient.putItemWithAudit(
      client,
      entity,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'fee_structure.created',
        subjectType: 'FEE_STRUCTURE',
        subjectId: entity.feeStructureId,
        schoolId,
        amount: entity.amount,
        after: pickAuditFields(entity, ['feeType', 'amount', 'currency', 'frequency', 'taxRate', 'academicYear']),
      }, context),
    );

    this.eventsService.publishFeeStructureCreated(
      context.tenantId,
      schoolId,
      entity.feeStructureId,
      entity.name,
    ).catch(err => this.logger.error(`Failed to publish FeeStructureCreated: ${err.message}`));

    this.auditLogger.log(
      AuditAction.FEE_STRUCTURE_CREATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'FEE_STRUCTURE', id: entity.feeStructureId, name: entity.name },
      { schoolId, feeType: entity.feeType, amount: entity.amount, currency: entity.currency },
    );
  }

  /**
   * #1939 / C8.1 — the school's fee list from one sheet, for one academic
   * year. Rows are checked as a whole first; a dry run stops there. Fees the
   * year already has are skipped, so a rerun of the same file writes nothing,
   * and a fee whose terms differ is left for the operator to change on the
   * fee itself. Each fee is written as `create` writes it, starting on the
   * year's first day.
   */
  async importFees(schoolId: string, dto: FeeStructureImportDto, context: RequestContext): Promise<FeeStructureImportResultDto> {
    const [years, school] = await Promise.all([
      this.identityClient.getAcademicYears(schoolId, context),
      this.identityClient.getSchoolDetails(schoolId, context),
    ]);
    if (!years || !school) {
      throw new ServiceUnavailableException({
        code: FinanceErrors.IDENTITY_UNAVAILABLE,
        message: 'The school or its academic years could not be looked up; try again',
      });
    }
    const year = years.find((y) => y.yearId === dto.academicYearId);
    if (!year) {
      throw new BadRequestException({ code: FinanceErrors.ACADEMIC_YEAR_NOT_FOUND, message: `Academic year ${dto.academicYearId} not found for this school` });
    }
    const effectiveFrom = year.startDate ?? localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null) ?? null);
    const existing = await this.listActiveForYear(schoolId, year.name, context);
    const rows = checkFeeRows(dto.rows, resolveValidGradeCodes(school), existing);
    if (dto.dryRun) return feeStructureImportResult(rows, year.name, true, 0);

    const currency = await resolveTenantCurrency(this.identityClient, undefined, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let written = 0;
    for (const r of rows) {
      if (r.outcome !== 'new' || !r.fee) continue;
      const entity = createFeeStructureEntity(context.tenantId, schoolId, {
        ...r.fee,
        academicYear: year.name,
        academicYearId: year.yearId,
        currency,
        effectiveFrom,
      }, context.userId);
      await this.writeNew(client, schoolId, entity, context);
      r.feeStructureId = entity.feeStructureId;
      written++;
    }
    return feeStructureImportResult(rows, year.name, false, written);
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: {
      feeType?: string;
      academicYear?: string;
      isActive?: boolean;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{ items: FeeStructure[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    // Build filter expression
    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};

    if (options.feeType) {
      filterParts.push('feeType = :feeType');
      filterValues[':feeType'] = options.feeType;
    }
    if (options.academicYear) {
      filterParts.push('academicYear = :academicYear');
      filterValues[':academicYear'] = options.academicYear;
    }
    if (options.isActive !== undefined) {
      filterParts.push('isActive = :isActive');
      filterValues[':isActive'] = options.isActive;
    }
    // A deleted fee is kept for history and the fee-family guard, not listed.
    filterParts.push('attribute_not_exists(deletedAt)');

    const result = await this.dynamoDBClient.queryGSI<FeeStructureEntity>(
      client,
      'GSI1',
      gsi1pk,
      'FEE_STRUCTURE',
      'begins_with',
      filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      Object.keys(filterValues).length > 0 ? filterValues : undefined,
      undefined,
      options.limit || 50,
      true,
      decodeCursor(options.cursor),
    );

    return {
      items: result.items.map(feeStructureEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Every active fee structure for the school in `academicYear`, read to the
   * end. `list()` reads one page with the filter applied after the page
   * limit, so it can return a partial catalog; deciding what a student is
   * billed, or whether a fee is a copy, needs all of it.
   */
  async listActiveForYear(
    schoolId: string,
    academicYear: string,
    context: RequestContext,
  ): Promise<FeeStructureEntity[]> {
    return this.readCatalogForYear(schoolId, academicYear, true, context);
  }

  /** Every fee structure row of the year, active, retired or deleted: what the billed-twice rule reads (#2361). */
  async listAllForYear(
    schoolId: string,
    academicYear: string,
    context: RequestContext,
  ): Promise<FeeStructureEntity[]> {
    return this.readCatalogForYear(schoolId, academicYear, false, context);
  }

  /**
   * The family of each fee in `fees` (see `fee-families.ts`), from every fee
   * structure in their academic years, active or retired. One catalog read
   * per year, so a request builds it once and reuses it for every student.
   */
  async getFeeFamilies(
    schoolId: string,
    fees: ReadonlyArray<Pick<FeeStructureEntity, 'feeStructureId' | 'academicYear'> & { academicYearId?: string }>,
    context: RequestContext,
  ): Promise<FeeFamilies> {
    const years = [...new Set(fees.map(fs => fs.academicYear).filter(Boolean))];
    const yearIds = [...new Set(fees.map(fs => fs.academicYearId).filter((id): id is string => !!id))];
    const rows = new Map<string, FeeStructureEntity>();
    const reads = [
      ...yearIds.map(id => this.readCatalogForYear(schoolId, id, false, context, 'academicYearId')),
      ...years.map(year => this.readCatalogForYear(schoolId, year, false, context)),
    ];
    for (const read of await Promise.all(reads)) for (const row of read) rows.set(row.feeStructureId, row);
    return buildFeeFamilies([...rows.values()], fees.map(fs => fs.feeStructureId));
  }

  /**
   * What each fee family of the year billed (see `fee-usage.ts`). The year is
   * its label, or its id resolved through identity. The year's invoices are
   * read once, up to `usageLimits` (then `truncated`), and the answer is kept
   * for USAGE_CACHE_TTL_MS.
   */
  async usage(
    schoolId: string,
    year: { academicYear?: string; academicYearId?: string },
    context: RequestContext,
  ): Promise<FeeStructureUsageResponse> {
    const academicYear = await this.resolveYearLabel(schoolId, year, context);
    const key = `${context.tenantId}:${schoolId}:${academicYear}`;
    const cached = this.usageCache.get(key);
    if (cached && Date.now() - cached.at < USAGE_CACHE_TTL_MS) return cached.value;

    const [catalog, invoiceRead, agreements] = await Promise.all([
      this.readCatalogForYear(schoolId, academicYear, false, context),
      this.readYearInvoices(schoolId, academicYear, context),
      this.readLiveAgreements(schoolId, context),
    ]);
    const value: FeeStructureUsageResponse = {
      schoolId,
      academicYear,
      items: summarizeFeeUsage(catalog, invoiceRead.items, agreements),
      truncated: invoiceRead.truncated,
    };
    if (this.usageCache.size >= USAGE_CACHE_MAX_ENTRIES) {
      this.usageCache.delete(this.usageCache.keys().next().value!);
    }
    this.usageCache.set(key, { value, at: Date.now() });
    return value;
  }

  /** #1508 — children billed twice for one fee family in the year, with the invoice ids. */
  async possibleDuplicates(
    schoolId: string,
    year: { academicYear?: string; academicYearId?: string },
    context: RequestContext,
  ): Promise<{ schoolId: string; academicYear: string; items: PossibleDuplicate[]; truncated: boolean }> {
    const academicYear = await this.resolveYearLabel(schoolId, year, context);
    const [catalog, invoiceRead] = await Promise.all([
      this.readCatalogForYear(schoolId, academicYear, false, context),
      this.readYearInvoices(schoolId, academicYear, context),
    ]);
    return { schoolId, academicYear, items: findPossibleDuplicates(catalog, invoiceRead.items), truncated: invoiceRead.truncated };
  }

  /** #1517 — same-name copies, test records and grades with no tuition fee in the year's catalog. */
  async cleanupReport(
    schoolId: string,
    year: { academicYear?: string; academicYearId?: string },
    context: RequestContext,
  ): Promise<{ schoolId: string; academicYear: string } & FeeCleanupReport> {
    const academicYear = await this.resolveYearLabel(schoolId, year, context);
    const [catalog, school] = await Promise.all([
      this.readCatalogForYear(schoolId, academicYear, false, context),
      this.identityClient.getSchoolDetails(schoolId, context),
    ]);
    const report = feeCleanupReport(catalog, resolveValidGradeCodes(school) ?? []);
    return { schoolId, academicYear, ...report };
  }

  /**
   * #1513 — the live fees of one year copied into another as inactive drafts
   * (price moved by `percentChange`), returned for review. The target year
   * must exist; a fee already copied there (same name and type) is skipped.
   */
  async copyYear(
    schoolId: string,
    dto: { fromAcademicYearId: string; toAcademicYearId: string; feeStructureIds?: string[]; percentChange?: number; dryRun?: boolean },
    context: RequestContext,
  ): Promise<{ items: FeeStructure[]; skipped: Array<{ feeStructureId: string; reason: string }> }> {
    const years = await this.identityClient.getAcademicYears(schoolId, context);
    if (!years) {
      throw new ServiceUnavailableException({
        code: FinanceErrors.IDENTITY_UNAVAILABLE,
        message: 'The academic years could not be looked up; try again',
      });
    }
    const from = years.find((y) => y.yearId === dto.fromAcademicYearId);
    const to = years.find((y) => y.yearId === dto.toAcademicYearId);
    if (!from || !to) {
      throw new BadRequestException({
        code: FinanceErrors.ACADEMIC_YEAR_NOT_FOUND,
        message: `Academic year ${!from ? dto.fromAcademicYearId : dto.toAcademicYearId} not found for this school`,
      });
    }
    if (from.yearId === to.yearId) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_YEAR_COPY, message: 'The source and target years are the same' });
    }
    const [source, existing] = await Promise.all([
      this.readCatalogForYear(schoolId, from.name, true, context),
      this.readCatalogForYear(schoolId, to.name, false, context),
    ]);
    const wanted = dto.feeStructureIds?.length ? new Set(dto.feeStructureIds) : undefined;
    const taken = new Set(existing.filter((fs) => !fs.deletedAt).map((fs) => `${fs.feeType}|${normalizeFeeName(fs.name)}`));
    const factor = 1 + (dto.percentChange ?? 0) / 100;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const items: FeeStructure[] = [];
    const skipped: Array<{ feeStructureId: string; reason: string }> = [];
    for (const fs of source) {
      if (fs.deletedAt || fs.isOverride || (wanted && !wanted.has(fs.feeStructureId))) continue;
      const key = `${fs.feeType}|${normalizeFeeName(fs.name)}`;
      if (taken.has(key)) {
        skipped.push({ feeStructureId: fs.feeStructureId, reason: 'ALREADY_IN_TARGET_YEAR' });
        continue;
      }
      taken.add(key);
      const entity = createFeeStructureEntity(context.tenantId, schoolId, {
        name: fs.name,
        description: fs.description,
        academicYear: to.name,
        academicYearId: to.yearId,
        feeType: fs.feeType,
        amount: Math.round(fs.amount * factor * 100) / 100,
        amountVaries: fs.amountVaries,
        currency: fs.currency,
        taxRate: fs.taxRate,
        taxType: fs.taxType,
        frequency: fs.frequency,
        gradeLevels: fs.gradeLevels,
        assignmentMode: fs.assignmentMode,
        autoApplyOnEnrollment: fs.autoApplyOnEnrollment,
        proRateOnMidTermEntry: fs.proRateOnMidTermEntry,
        effectiveFrom: to.startDate ?? fs.effectiveFrom,
        dueDateRule: fs.dueDateRule,
        enrollmentTypes: fs.enrollmentTypes,
      }, context.userId);
      entity.isActive = false;
      if (!dto.dryRun) {
        await this.dynamoDBClient.putItemWithAudit(
          client,
          entity,
          buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
            action: 'fee_structure.created',
            subjectType: 'FEE_STRUCTURE',
            subjectId: entity.feeStructureId,
            schoolId,
            amount: entity.amount,
            after: { ...pickAuditFields(entity, ['feeType', 'amount', 'currency', 'frequency', 'academicYear']), copiedFrom: fs.feeStructureId },
          }, context),
        );
      }
      items.push(feeStructureEntityToDto(entity));
    }
    return { items, skipped };
  }

  private async resolveYearLabel(
    schoolId: string,
    year: { academicYear?: string; academicYearId?: string },
    context: RequestContext,
  ): Promise<string> {
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    const label = text(year.academicYear);
    if (label) return label;
    const yearId = text(year.academicYearId);
    if (!yearId) {
      throw new BadRequestException({
        code: FinanceErrors.ACADEMIC_YEAR_REQUIRED,
        message: 'academicYear or academicYearId is required',
      });
    }
    const years = await this.identityClient.getAcademicYears(schoolId, context);
    if (!years) {
      throw new ServiceUnavailableException({
        code: FinanceErrors.IDENTITY_UNAVAILABLE,
        message: 'The academic year could not be looked up; try again',
      });
    }
    const found = years.find((y) => y.yearId === yearId);
    if (!found) {
      throw new BadRequestException({
        code: FinanceErrors.ACADEMIC_YEAR_NOT_FOUND,
        message: `Academic year ${yearId} not found for this school`,
      });
    }
    return found.name;
  }

  private async readYearInvoices(
    schoolId: string,
    academicYear: string,
    context: RequestContext,
  ): Promise<{ items: InvoiceEntity[]; truncated: boolean }> {
    const { pageSize, maxInvoices, maxPages, timeBudgetMs } = this.usageLimits;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const started = Date.now();
    const items: InvoiceEntity[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result = await this.dynamoDBClient.queryGSI<InvoiceEntity>(
        client,
        'GSI1',
        gsi1pk,
        'INVOICE#',
        'begins_with',
        'academicYear = :academicYear',
        { ':academicYear': academicYear },
        undefined,
        pageSize,
        true,
        decodeCursor(cursor),
      );
      items.push(...result.items);
      if (!result.lastEvaluatedKey) return { items, truncated: false };
      cursor = result.lastEvaluatedKey;
      if (items.length >= maxInvoices || Date.now() - started >= timeBudgetMs) break;
    }
    this.logger.warn(`usage: schoolId=${schoolId} stopped at ${items.length} invoices; figures are partial`);
    return { items, truncated: true };
  }

  /** Every year label the fees bound to this year carry, retired fees included. */
  async yearLabels(schoolId: string, yearId: string, context: RequestContext): Promise<string[]> {
    const fees = await this.readCatalogForYear(schoolId, yearId, false, context, 'academicYearId');
    return [...new Set(fees.map(f => f.academicYear).filter(Boolean))] as string[];
  }

  /** Agreements live on the school's today; undefined when they could not be read. */
  private async readLiveAgreements(
    schoolId: string,
    context: RequestContext,
  ): Promise<BillingAgreementEntity[] | undefined> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
      const tz = (await this.identityClient.getTenantTimezone(context).catch(() => null)) || 'UTC';
      const today = localIsoDate(tz);
      const rows: BillingAgreementEntity[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < this.usageLimits.maxPages; page++) {
        const result = await this.dynamoDBClient.queryGSI<BillingAgreementEntity>(
          client, 'GSI1', gsi1pk, 'AGREEMENT#active#', 'begins_with',
          undefined, undefined, undefined, this.usageLimits.pageSize, true, decodeCursor(cursor),
        );
        rows.push(...result.items);
        if (!result.lastEvaluatedKey) {
          return rows.filter((a) => a.isActive !== false && a.effectiveFrom <= today && today <= a.effectiveTo);
        }
        cursor = result.lastEvaluatedKey;
      }
      this.logger.warn(`usage: schoolId=${schoolId} active agreements past ${this.usageLimits.maxPages} pages; counts left out`);
      return undefined;
    } catch (err: unknown) {
      this.logger.warn(`usage: agreements unread: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
      return undefined;
    }
  }

  private async readCatalogForYear(
    schoolId: string,
    academicYear: string,
    activeOnly: boolean,
    context: RequestContext,
    yearField: 'academicYear' | 'academicYearId' = 'academicYear',
  ): Promise<FeeStructureEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const items: FeeStructureEntity[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < CATALOG_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<FeeStructureEntity>(
        client,
        'GSI1',
        gsi1pk,
        'FEE_STRUCTURE',
        'begins_with',
        activeOnly ? `isActive = :isActive AND ${yearField} = :academicYear` : `${yearField} = :academicYear`,
        activeOnly ? { ':isActive': true, ':academicYear': academicYear } : { ':academicYear': academicYear },
        undefined,
        CATALOG_PAGE_SIZE,
        true,
        decodeCursor(cursor),
      );
      items.push(...result.items);
      if (!result.lastEvaluatedKey) return items;
      cursor = result.lastEvaluatedKey;
    }
    throw new Error(
      `readCatalogForYear: fee catalog for school ${schoolId} year ${academicYear} still unfinished ` +
        `after ${CATALOG_MAX_PAGES} pages`,
    );
  }

  async get(
    schoolId: string,
    feeStructureId: string,
    context: RequestContext,
  ): Promise<FeeStructure> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.feeStructure(schoolId, feeStructureId);

    const entity = await this.dynamoDBClient.getItem<FeeStructureEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    // A deleted fee is kept for history and the fee-family guard; the response
    // has no deletedAt, so returning it would show it as merely retired.
    if (!entity || entity.deletedAt) {
      throw new NotFoundException(`Fee structure ${feeStructureId} not found`);
    }

    return feeStructureEntityToDto(entity);
  }

  async update(
    schoolId: string,
    feeStructureId: string,
    dto: UpdateFeeStructureDto,
    context: RequestContext,
  ): Promise<FeeStructure> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.feeStructure(schoolId, feeStructureId);

    // Verify exists
    const existing = await this.dynamoDBClient.getItem<FeeStructureEntity>(
      client,
      context.tenantId,
      entityKey,
      { consistentRead: dto.expectedVersion !== undefined },
    );
    if (!existing) {
      throw new NotFoundException(`Fee structure ${feeStructureId} not found`);
    }
    if (existing.deletedAt) {
      throw new NotFoundException(`Fee structure ${feeStructureId} has been deleted`);
    }
    // A page that says which version it read never writes over a later one.
    const replaced = !existing.isActive && !!existing.replacedByFeeStructureId;
    if (dto.expectedVersion !== undefined && (dto.expectedVersion !== existing.version || replaced)) {
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
    }

    // Only fields whose value differs count. A client that sends the whole
    // form must not turn a rename into a new price version.
    const current = { ...existing, assignmentMode: existing.assignmentMode ?? 'grade' };
    const updateFields = Object.entries(dto).filter(
      ([key, v]) => key !== 'reason' && key !== 'expectedVersion' && v !== undefined && !sameValue(v, (current as any)[key]),
    );
    if (updateFields.length === 0) return feeStructureEntityToDto(existing);

    const changedFields = updateFields.map(([k]) => k);
    const changes = Object.fromEntries(updateFields) as Partial<FeeStructureEntity>;
    if (existing.amountVaries && (changes.amount !== undefined || changes.frequency !== undefined || changes.autoApplyOnEnrollment || changes.proRateOnMidTermEntry)) {
      throw new BadRequestException({
        code: FinanceErrors.VARYING_FEE_INVALID,
        message: 'A fee with no set price has no amount or schedule to change, and is never billed automatically.',
      });
    }
    if (!existing.amountVaries && changes.amount !== undefined && !(changes.amount > 0)) {
      throw new BadRequestException({ code: FinanceErrors.VARYING_FEE_INVALID, message: 'Enter an amount above zero.' });
    }
    const hasFinancialChange = changedFields.some(f => FINANCIAL_FIELDS.includes(f));
    const auditContext = { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role };

    if (changes.isActive === true) {
      if (hasFinancialChange) {
        throw notCurrent(feeStructureId, 'Make the fee active first, then change its amount or tax.');
      }
      if (await this.isReplaced(schoolId, existing, context)) {
        throw notCurrent(feeStructureId, 'A newer version of this fee replaced it, so it cannot be made active again.');
      }
    }

    const activeAfter = changes.isActive ?? existing.isActive;
    if (activeAfter && (changes.isActive === true || changedFields.some(f => IDENTITY_FIELDS.includes(f)))) {
      await this.assertNoActiveCopy(schoolId, { ...existing, ...changes }, feeStructureId, context);
    }

    if (hasFinancialChange) {
      if (!existing.isActive) {
        throw notCurrent(feeStructureId, 'Only an active fee can change its amount or tax.');
      }
      if (changes.isActive === false) {
        throw new BadRequestException('Change the amount or tax, or retire the fee, not both in one request.');
      }

      // #1512 — a new price from a later date waits for it; the fee keeps billing at its price until then.
      const today = await this.schoolToday(context);
      if (changes.effectiveFrom && changes.effectiveFrom.slice(0, 10) > today) {
        return this.schedulePriceChange(schoolId, existing, changes, changedFields, dto.reason, today, context);
      }
      const pending = pendingPrice(existing, today);
      if (pending) throw pricePending(feeStructureId, pending);
      // Fields the change leaves alone keep the price in force today, which may be a scheduled one.
      const inForce = scheduledPriceOn(existing, today);

      // ---- Versioned update: create new entity + deactivate old one atomically ----
      const newId = uuid();
      const now = new Date().toISOString();
      // The new version is billed at its own price; the schedule stays with the version it priced.
      const current: FeeStructureEntity = { ...existing };
      delete current.priceSchedule;
      const newEntity: FeeStructureEntity = {
        ...current,
        ...(inForce ? { amount: inForce.amount, taxRate: inForce.taxRate, taxType: inForce.taxType } : {}),
        ...changes,
        ...(dto.reason ? { changeReason: dto.reason } : {}),
        entityKey: EntityKeyBuilder.feeStructure(schoolId, newId),
        feeStructureId: newId,
        versionParentId: existing.versionParentId || existing.feeStructureId,
        version: existing.version + 1,
        isActive: true,
        updatedAt: now,
        updatedBy: context.userId,
        createdAt: now,
        createdBy: context.userId,
        gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        gsi1sk: GSIKeyBuilder.entitySort('FEE_STRUCTURE', `${existing.feeType}#${(changes.name || existing.name).toUpperCase()}`),
      };

      // Atomic: create new version + deactivate old
      try {
        await this.dynamoDBClient.transactWrite(client, [
          {
            Put: {
              TableName: this.dynamoDBClient.getTableName(),
              Item: newEntity as any,
            },
          },
          {
            Update: {
              TableName: this.dynamoDBClient.getTableName(),
              Key: { tenantId: context.tenantId, entityKey: existing.entityKey },
              UpdateExpression: 'SET isActive = :false, updatedAt = :now, updatedBy = :userId, replacedByFeeStructureId = :newId',
              ConditionExpression: '#v = :currentVersion AND isActive = :true',
              ExpressionAttributeNames: { '#v': 'version' },
              ExpressionAttributeValues: {
                ':false': false,
                ':true': true,
                ':now': now,
                ':userId': context.userId,
                ':currentVersion': existing.version,
                ':newId': newId,
              },
            },
          },
          buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
            action: 'fee_structure.versioned',
            subjectType: 'FEE_STRUCTURE',
            subjectId: feeStructureId,
            schoolId,
            reason: dto.reason,
            amount: newEntity.amount,
            refs: { newFeeStructureId: newId, versionParentId: newEntity.versionParentId },
            before: { version: existing.version, ...pickAuditFields(existing, changedFields) },
            after: { version: newEntity.version, ...changes },
          }, context),
        ]);
      } catch (err) {
        // The old row changed, or was retired or replaced, after we read it.
        if (isConditionalCancel(err)) {
          throw notCurrent(feeStructureId, 'This fee was changed or replaced since it was opened. Reload it and try again.');
        }
        throw err;
      }

      this.eventsService.publishFeeStructureVersioned(
        context.tenantId,
        schoolId,
        feeStructureId,
        newId,
        newEntity.version,
        changedFields,
      ).catch(err => this.logger.error(`Failed to publish FeeStructureVersioned: ${err.message}`));

      this.auditLogger.log(
        AuditAction.FEE_STRUCTURE_VERSIONED,
        auditContext,
        { type: 'FEE_STRUCTURE', id: newId, name: newEntity.name },
        {
          schoolId,
          previousId: feeStructureId,
          previousVersion: existing.version,
          newVersion: newEntity.version,
          versionParentId: newEntity.versionParentId,
          changedFields,
          reason: dto.reason,
        },
      );

      return feeStructureEntityToDto(newEntity);
    }

    // ---- In-place update for non-financial fields ----
    const setParts: string[] = ['updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#v = #v + :one'];
    const exprValues: Record<string, any> = {
      ':updatedAt': new Date().toISOString(),
      ':updatedBy': context.userId,
      ':one': 1,
      ':currentVersion': existing.version,
    };
    const exprNames: Record<string, string> = { '#v': 'version' };

    // Aliased: `name` (and others) are DynamoDB reserved words.
    for (const [key, value] of updateFields) {
      setParts.push(`#f_${key} = :f_${key}`);
      exprNames[`#f_${key}`] = key;
      exprValues[`:f_${key}`] = value;
    }

    // If name changed, update GSI1SK (feeType is immutable after creation)
    if (changes.name) {
      setParts.push('gsi1sk = :gsi1sk');
      exprValues[':gsi1sk'] = GSIKeyBuilder.entitySort('FEE_STRUCTURE', `${existing.feeType}#${changes.name.toUpperCase()}`);
    }

    const updated = await this.dynamoDBClient.updateItemWithAudit<FeeStructureEntity>(
      client,
      context.tenantId,
      entityKey,
      `SET ${setParts.join(', ')}`,
      exprValues,
      dto.expectedVersion === undefined ? '#v = :currentVersion' : '#v = :currentVersion AND attribute_not_exists(replacedByFeeStructureId)',
      exprNames,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'fee_structure.updated',
        subjectType: 'FEE_STRUCTURE',
        subjectId: feeStructureId,
        schoolId,
        reason: dto.reason,
        before: pickAuditFields(existing, changedFields),
        after: changes,
      }, context),
    );

    this.eventsService.publishFeeStructureUpdated(
      context.tenantId,
      schoolId,
      feeStructureId,
      changedFields,
    ).catch(err => this.logger.error(`Failed to publish FeeStructureUpdated: ${err.message}`));

    this.auditLogger.log(
      AuditAction.FEE_STRUCTURE_UPDATED,
      auditContext,
      { type: 'FEE_STRUCTURE', id: feeStructureId, name: updated.name },
      { schoolId, updatedFields: changedFields, reason: dto.reason },
    );

    return feeStructureEntityToDto(updated);
  }

  /**
   * True when another version in this fee's chain was created after it, i.e.
   * a price change replaced it. Making it active again would bill both.
   */
  /** Today in the tenant's time zone (UTC when it is unknown; never throws). */
  private async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
  }

  /**
   * #1512 — a new amount or tax from a later date. The fee keeps its price and
   * stays the one that is listed and billed; the change is a version row that
   * waits (inactive, `scheduledForFeeStructureId`) and an entry in the fee's
   * `priceSchedule`, which billing reads by the bill's period.
   */
  private async schedulePriceChange(
    schoolId: string,
    existing: FeeStructureEntity,
    changes: Partial<FeeStructureEntity>,
    changedFields: string[],
    reason: string | undefined,
    today: string,
    context: RequestContext,
  ): Promise<FeeStructure> {
    const from = changes.effectiveFrom!.slice(0, 10);
    const others = changedFields.filter((f) => !FINANCIAL_FIELDS.includes(f) && f !== 'effectiveFrom');
    if (others.length > 0) {
      throw new BadRequestException(`A price change from a later date changes only the amount or tax; change ${others.join(', ')} on its own.`);
    }
    if (existing.effectiveTo && from > existing.effectiveTo.slice(0, 10)) {
      throw new BadRequestException(`The fee ends on ${existing.effectiveTo.slice(0, 10)}, before ${from}.`);
    }
    const pending = pendingPrice(existing, today);
    if (pending) throw pricePending(existing.feeStructureId, pending);
    await this.assertNotBilledFrom(schoolId, existing, from, context);

    const before = scheduledPriceOn(existing, from) ?? existing;
    const newId = uuid();
    const entry: ScheduledPrice = {
      feeStructureId: newId,
      effectiveFrom: from,
      amount: changes.amount ?? before.amount,
      taxRate: changes.taxRate ?? before.taxRate,
      taxType: changes.taxType ?? before.taxType,
    };
    const schedule = [...(existing.priceSchedule ?? []), entry];
    const now = new Date().toISOString();
    const row: FeeStructureEntity = {
      ...existing,
      amount: entry.amount,
      taxRate: entry.taxRate,
      taxType: entry.taxType,
      entityKey: EntityKeyBuilder.feeStructure(schoolId, newId),
      feeStructureId: newId,
      versionParentId: existing.versionParentId || existing.feeStructureId,
      version: existing.version + 1,
      isActive: false,
      effectiveFrom: from,
      scheduledForFeeStructureId: existing.feeStructureId,
      ...(reason ? { changeReason: reason } : {}),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
    };
    delete row.priceSchedule;

    const table = this.dynamoDBClient.getTableName();
    try {
      await this.dynamoDBClient.transactWrite(await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken), [
        { Put: { TableName: table, Item: { ...row }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: existing.entityKey },
            UpdateExpression: 'SET priceSchedule = :schedule, updatedAt = :now, updatedBy = :userId',
            // Unchanged since it was read: same version, still active, no other change scheduled meanwhile.
            ConditionExpression: '#v = :currentVersion AND isActive = :true AND (attribute_not_exists(priceSchedule) OR size(priceSchedule) = :entries)',
            ExpressionAttributeNames: { '#v': 'version' },
            ExpressionAttributeValues: {
              ':schedule': schedule,
              ':now': now,
              ':userId': context.userId,
              ':currentVersion': existing.version,
              ':true': true,
              ':entries': existing.priceSchedule?.length ?? 0,
            },
          },
        },
        buildAuditPut(table, context.tenantId, {
          action: 'fee_structure.price_scheduled',
          subjectType: 'FEE_STRUCTURE',
          subjectId: existing.feeStructureId,
          schoolId,
          reason,
          amount: entry.amount,
          refs: { newFeeStructureId: newId, versionParentId: row.versionParentId, effectiveFrom: from },
          before: pickAuditFields(before as FeeStructureEntity, changedFields.filter((f) => f !== 'effectiveFrom')),
          after: { amount: entry.amount, taxRate: entry.taxRate, taxType: entry.taxType, effectiveFrom: from },
        }, context),
      ]);
    } catch (err) {
      if (isConditionalCancel(err)) {
        throw notCurrent(existing.feeStructureId, 'This fee was changed or replaced since it was opened. Reload it and try again.');
      }
      throw err;
    }

    // A bill written between the first check and the transaction kept the old price. Look again now
    // that the schedule is in place; if one slipped in, take the change back out and say so.
    try {
      await this.assertNotBilledFrom(schoolId, existing, from, context);
    } catch (err) {
      if (err instanceof ConflictException) {
        await this.cancelScheduledPrice(schoolId, row, context, true);
        throw err;
      }
      this.logger.warn(`Price change ${newId} kept without the second billed check: ${(err as Error).message}`);
    }

    this.eventsService.publishFeeStructureUpdated(context.tenantId, schoolId, existing.feeStructureId, ['priceSchedule'])
      .catch(err => this.logger.error(`Failed to publish FeeStructureUpdated: ${err.message}`));
    this.auditLogger.log(
      AuditAction.FEE_STRUCTURE_VERSIONED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'FEE_STRUCTURE', id: newId, name: row.name },
      { schoolId, previousId: existing.feeStructureId, effectiveFrom: from, changedFields, reason },
    );
    return feeStructureEntityToDto({ ...existing, priceSchedule: schedule, updatedAt: now, updatedBy: context.userId });
  }

  /**
   * #1512 — 409 FEE_PRICE_CHANGE_BILLED when the fee (any id of its family)
   * was billed for a period that ends on or after `from`: that bill would
   * keep the old price. A period that names no month or term counts as its
   * bill's date. Cancelled bills do not count.
   */
  private async assertNotBilledFrom(schoolId: string, fee: FeeStructureEntity, from: string, context: RequestContext): Promise<void> {
    const [catalog, invoiceRead, years] = await Promise.all([
      this.readCatalogForYear(schoolId, fee.academicYear, false, context),
      this.readYearInvoices(schoolId, fee.academicYear, context),
      this.identityClient.getAcademicYears(schoolId, context),
    ]);
    if (!years) {
      throw new ServiceUnavailableException({ code: FinanceErrors.IDENTITY_UNAVAILABLE, message: 'The academic year could not be looked up; try again' });
    }
    if (invoiceRead.truncated) {
      throw new ServiceUnavailableException({
        code: FinanceErrors.BILLING_HISTORY_TOO_LARGE,
        message: 'Billing history is too large to check right now; try again',
      });
    }
    const year = years.find((y) => y.yearId === fee.academicYearId || sameYear(y.name, fee.academicYear));
    const range: ProRateYear | undefined = year?.startDate && year.endDate ? { startDate: year.startDate.slice(0, 10), endDate: year.endDate.slice(0, 10) } : undefined;
    if (range && fee.frequency === 'term') {
      const terms = await this.identityClient.getTermsForYear(schoolId, year!.yearId, context);
      if (!terms) {
        throw new ServiceUnavailableException({ code: FinanceErrors.IDENTITY_UNAVAILABLE, message: 'The school\'s terms could not be looked up; try again' });
      }
      range.terms = terms;
    }
    const family = buildFeeFamilies(catalog, [fee.feeStructureId]).get(fee.feeStructureId)!;
    const billed = invoiceRead.items.filter((inv) => {
      if (inv.status === 'cancelled' || !(inv.lineItems ?? []).some((line) => family.has(line.feeStructureId))) return false;
      const billDate = (inv.postedDate ?? inv.issuedDate ?? inv.createdAt).slice(0, 10);
      return (billedThrough(inv.billingPeriod, billDate, range) ?? billDate) >= from;
    });
    if (billed.length > 0) {
      throw new ConflictException({
        code: FinanceErrors.FEE_PRICE_CHANGE_BILLED,
        message: `This fee is already billed for a period that ends on or after ${from} (${billed.slice(0, 5).map((inv) => inv.invoiceNumber).join(', ')}${billed.length > 5 ? ', …' : ''}). Choose a later date, or cancel those bills first.`,
        feeStructureId: fee.feeStructureId,
        invoiceCount: billed.length,
      });
    }
  }

  /** #1512 — deleting a version that waits for its date cancels that price change. */
  private async cancelScheduledPrice(
    schoolId: string,
    version: FeeStructureEntity,
    context: RequestContext,
    /** Taking back a change a bill raced past: the bill is the reason, so the billed check would only refuse it. */
    raced = false,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const owner = await this.dynamoDBClient.getItem<FeeStructureEntity>(
      client, context.tenantId, EntityKeyBuilder.feeStructure(schoolId, version.scheduledForFeeStructureId!),
    );
    const entry = owner?.priceSchedule?.find((e) => e.feeStructureId === version.feeStructureId);
    if (owner && entry && !raced) {
      if (entry.effectiveFrom <= await this.schoolToday(context)) {
        throw notCurrent(version.feeStructureId, `This price is in force since ${entry.effectiveFrom}; change the price again instead.`);
      }
      await this.assertNotBilledFrom(schoolId, owner, entry.effectiveFrom, context);
    }
    const rest = (owner?.priceSchedule ?? []).filter((e) => e.feeStructureId !== version.feeStructureId);
    const now = new Date().toISOString();
    const table = this.dynamoDBClient.getTableName();
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: version.entityKey },
            UpdateExpression: 'SET isActive = :inactive, deletedAt = :now, updatedAt = :now, updatedBy = :userId',
            ConditionExpression: 'attribute_exists(entityKey) AND attribute_not_exists(deletedAt)',
            ExpressionAttributeValues: { ':inactive': false, ':now': now, ':userId': context.userId },
          },
        },
        ...(owner && entry
          ? [{
              Update: {
                TableName: table,
                Key: { tenantId: context.tenantId, entityKey: owner.entityKey },
                UpdateExpression: rest.length > 0
                  ? 'SET priceSchedule = :schedule, updatedAt = :now, updatedBy = :userId'
                  : 'REMOVE priceSchedule SET updatedAt = :now, updatedBy = :userId',
                ConditionExpression: 'size(priceSchedule) = :entries',
                ExpressionAttributeValues: {
                  ...(rest.length > 0 ? { ':schedule': rest } : {}),
                  ':now': now,
                  ':userId': context.userId,
                  ':entries': owner.priceSchedule!.length,
                },
              },
            }]
          : []),
        buildAuditPut(table, context.tenantId, {
          action: 'fee_structure.price_change_cancelled',
          subjectType: 'FEE_STRUCTURE',
          subjectId: version.scheduledForFeeStructureId!,
          schoolId,
          amount: version.amount,
          refs: { cancelledFeeStructureId: version.feeStructureId, ...(entry ? { effectiveFrom: entry.effectiveFrom } : {}) },
          before: { priceSchedule: owner?.priceSchedule?.length ?? 0 },
          after: { priceSchedule: rest.length },
        }, context),
      ]);
    } catch (err) {
      if (isConditionalCancel(err)) {
        if (raced) this.logger.warn(`Price change rollback lost its condition for fee ${version.feeStructureId}; the raced change stays scheduled`);
        throw notCurrent(version.feeStructureId, 'This fee was changed since it was opened. Reload it and try again.');
      }
      throw err;
    }
    this.logger.log(`Cancelled scheduled price ${version.feeStructureId} of fee structure ${version.scheduledForFeeStructureId}`);
  }

  private async isReplaced(
    schoolId: string,
    fee: FeeStructureEntity,
    context: RequestContext,
  ): Promise<boolean> {
    const chain = await this.readVersionChain(schoolId, fee, context);
    // A version waiting for its date (#1512) prices this fee; it does not replace it.
    return chain.some((v) => v.feeStructureId !== fee.feeStructureId && v.createdAt > fee.createdAt && v.scheduledForFeeStructureId !== fee.feeStructureId);
  }

  private async readVersionChain(
    schoolId: string,
    fee: FeeStructureEntity,
    context: RequestContext,
  ): Promise<FeeStructureEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const parentId = fee.versionParentId || fee.feeStructureId;
    // The filter runs after DynamoDB's 1 MB page read over every fee in the
    // school, so a chain member can sit on any page; a missed one would let a
    // replaced version be made active next to the one that replaced it.
    const items: FeeStructureEntity[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < CATALOG_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.query<FeeStructureEntity>(
        client,
        context.tenantId,
        `FEE_STRUCTURE#${schoolId}#`,
        'entityType = :et AND (versionParentId = :parentId OR feeStructureId = :parentId)',
        { ':et': 'FEE_STRUCTURE', ':parentId': parentId },
        undefined,
        undefined,
        decodeCursor(cursor),
      );
      items.push(...result.items);
      if (!result.lastEvaluatedKey) return items;
      cursor = result.lastEvaluatedKey;
    }
    throw new Error(
      `readVersionChain: version chain of fee structure ${fee.feeStructureId} still unfinished ` +
        `after ${CATALOG_MAX_PAGES} pages`,
    );
  }

  /**
   * Refuses a fee identical to an active one, naming the one that exists, so a
   * client that re-runs a setup reuses the fee instead of adding another.
   * Read-then-write: two concurrent identical writes can both pass, which is
   * what the dedupe script is for.
   */
  private async assertNoActiveCopy(
    schoolId: string,
    fee: FeeStructureIdentityFields | (Omit<FeeStructureEntity, 'effectiveTo'> & { effectiveTo?: string | null }),
    selfId: string | null,
    context: RequestContext,
  ): Promise<void> {
    const identity = feeStructureIdentityKey({ ...fee, schoolId, effectiveTo: fee.effectiveTo ?? undefined });
    const copy = (await this.listActiveForYear(schoolId, fee.academicYear, context)).find(
      (fs) => fs.feeStructureId !== selfId && feeStructureIdentityKey(fs) === identity,
    );
    if (copy) {
      throw new ConflictException({
        code: FinanceErrors.FEE_STRUCTURE_DUPLICATE,
        message:
          `An active fee structure "${copy.name}" with the same year, type, amount, frequency, ` +
          `grades, enrollment types, tax and dates already exists. Use it, or change one of those fields.`,
        existingFeeStructureId: copy.feeStructureId,
      });
    }
  }

  async getVersionHistory(
    schoolId: string,
    feeStructureId: string,
    context: RequestContext,
  ): Promise<FeeStructure[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.feeStructure(schoolId, feeStructureId);

    // Get the target fee structure to determine the version chain root
    const entity = await this.dynamoDBClient.getItem<FeeStructureEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!entity || entity.deletedAt) {
      throw new NotFoundException(`Fee structure ${feeStructureId} not found`);
    }

    // Deleted versions are left out for the same reason get() 404s them.
    return (await this.readVersionChain(schoolId, entity, context))
      .filter((v) => !v.deletedAt)
      .sort((a, b) => a.version - b.version)
      .map(feeStructureEntityToDto);
  }

  async delete(
    schoolId: string,
    feeStructureId: string,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.feeStructure(schoolId, feeStructureId);

    // Always a soft delete (F-10.3): a hard-deleted fee vanished from the
    // fee-family guard, so re-creating it billed a period a second time.
    const entity = await this.dynamoDBClient.getItem<FeeStructureEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!entity) {
      throw new NotFoundException(`Fee structure ${feeStructureId} not found`);
    }
    // Deleting again keeps the first deletedAt.
    if (entity.deletedAt) return;
    if (entity.scheduledForFeeStructureId) return this.cancelScheduledPrice(schoolId, entity, context);

    // Retire (isActive:false) keeps billing history whole; delete is only for
    // a fee nothing was ever billed from, in any invoice status.
    const [catalog, invoiceRead] = await Promise.all([
      this.readCatalogForYear(schoolId, entity.academicYear, false, context),
      this.readYearInvoices(schoolId, entity.academicYear, context),
    ]);
    const family = buildFeeFamilies(catalog, [entity.feeStructureId]).get(entity.feeStructureId)!;
    const billed = invoiceRead.items.filter((inv) =>
      (inv.lineItems ?? []).some((line) => family.has(line.feeStructureId)),
    );
    if (billed.length > 0) {
      throw new ConflictException({
        code: FinanceErrors.FEE_STRUCTURE_BILLED,
        message: 'Invoices were billed from this fee; retire it instead of deleting it.',
        feeStructureId,
        invoiceCount: billed.length,
      });
    }
    if (invoiceRead.truncated) {
      throw new ServiceUnavailableException({
        code: FinanceErrors.BILLING_HISTORY_TOO_LARGE,
        message: 'Billing history is too large to check right now; retire the fee instead or try again',
      });
    }

    const now = new Date().toISOString();
    await this.dynamoDBClient.updateItemWithAudit(
      client,
      context.tenantId,
      entityKey,
      'SET isActive = :inactive, deletedAt = :now, updatedAt = :now, updatedBy = :userId',
      { ':inactive': false, ':now': now, ':userId': context.userId },
      'attribute_exists(entityKey)',
      undefined,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'fee_structure.deleted',
        subjectType: 'FEE_STRUCTURE',
        subjectId: feeStructureId,
        schoolId,
        amount: entity.amount,
        before: { isActive: entity.isActive },
        after: { isActive: false, deletedAt: now },
      }, context),
    );
    this.logger.log(`Soft-deleted fee structure ${feeStructureId} (v${entity.version})`);
  }

  /**
   * Get fee structures that auto-apply on enrollment for a school/grade.
   * Filters server-side for autoApplyOnEnrollment=true + grade level match.
   */
  async getEnrollmentFees(
    schoolId: string,
    gradeLevel: string,
    context: RequestContext,
    enrollmentType?: string,
  ): Promise<FeeStructureEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    // Every page: deleted fees stay in this partition (FIN-2.9), and a Limit
    // applies before the filter, so one page could miss auto-apply fees.
    const autoApply: FeeStructureEntity[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<FeeStructureEntity>(
        client,
        'GSI1',
        gsi1pk,
        'FEE_STRUCTURE',
        'begins_with',
        'isActive = :isActive AND autoApplyOnEnrollment = :autoApply',
        { ':isActive': true, ':autoApply': true },
        undefined,
        undefined,
        false,
        decodeCursor(cursor),
      );
      autoApply.push(...page.items);
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);

    // Client-side filters: grade level + enrollment type. An opt-in fee is
    // never auto-applied: a student who is just enrolling has no assignment.
    return autoApply.filter((fs) => {
      if (fs.assignmentMode === 'opt_in' || fs.amountVaries) return false;
      const gradeMatch = fs.gradeLevels.length === 0 || fs.gradeLevels.includes(gradeLevel);
      if (!gradeMatch) return false;

      // If enrollmentType provided, filter fees that apply to it
      if (enrollmentType && fs.enrollmentTypes && fs.enrollmentTypes.length > 0) {
        return fs.enrollmentTypes.includes(enrollmentType as typeof fs.enrollmentTypes[number]);
      }
      return true;
    });
  }

  /**
   * Fetch multiple fee structures by IDs (used by invoice generation)
   */
  async getByIds(
    schoolId: string,
    feeStructureIds: string[],
    context: RequestContext,
  ): Promise<FeeStructureEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const keys = feeStructureIds.map(id => ({
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.feeStructure(schoolId, id),
    }));

    return this.dynamoDBClient.batchGetItems<FeeStructureEntity>(client, keys);
  }

  /**
   * Get child overrides for a parent fee structure (Sprint 6.5)
   */
  async getOverrides(
    schoolId: string,
    feeStructureId: string,
    context: RequestContext,
  ): Promise<FeeStructure[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const result = await this.dynamoDBClient.queryGSI<FeeStructureEntity>(
      client,
      'GSI1',
      gsi1pk,
      'FEE_STRUCTURE',
      'begins_with',
      'templateParentId = :parentId AND isActive = :isActive',
      { ':parentId': feeStructureId, ':isActive': true },
      undefined,
      100,
      false,
    );

    return result.items.map(feeStructureEntityToDto);
  }

  /**
   * Get the most applicable fee for a student's grade level.
   * Child overrides take precedence over parent templates.
   */
  async getApplicableFee(
    schoolId: string,
    feeStructureId: string,
    gradeLevel: string,
    context: RequestContext,
  ): Promise<FeeStructure> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.feeStructure(schoolId, feeStructureId);

    const parent = await this.dynamoDBClient.getItem<FeeStructureEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!parent) {
      throw new NotFoundException(`Fee structure ${feeStructureId} not found`);
    }

    // Look for child overrides matching the grade level
    const overrides = await this.getOverrides(schoolId, feeStructureId, context);
    const matchingOverride = overrides.find(
      o => o.gradeLevels.includes(gradeLevel),
    );

    if (matchingOverride) {
      return matchingOverride;
    }

    return feeStructureEntityToDto(parent);
  }
}
