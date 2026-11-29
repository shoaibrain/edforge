import { Injectable, Logger, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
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
import { AuditLoggerService, AuditAction } from '@app/logger';
import { ORDERED_GRADES } from '@aibrains/shared-types';
import type { FeeStructure, CreateFeeStructureDto, UpdateFeeStructureDto } from '@aibrains/shared-types';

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

function isConditionalCancel(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string } | undefined> };
  return e?.name === 'TransactionCanceledException'
    && (e.CancellationReasons ?? []).some((r) => r?.Code === 'ConditionalCheckFailed');
}

/** Page size and page cap for reading a school year's whole fee catalog. */
const CATALOG_PAGE_SIZE = 200;
const CATALOG_MAX_PAGES = 50;

@Injectable()
export class FeeStructuresService {
  private readonly logger = new Logger(FeeStructuresService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');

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

    // Validate currency matches workspace settings
    if (dto.currency) {
      const ws = await this.identityClient.getWorkspaceSettings(context);
      if (ws?.regional?.defaultCurrency && dto.currency !== ws.regional.defaultCurrency) {
        this.logger.warn(
          `Currency mismatch: received ${dto.currency}, expected ${ws.regional.defaultCurrency} for tenant ${context.tenantId}`,
        );
        throw new BadRequestException(
          `Currency mismatch: tenant is configured for ${ws.regional.defaultCurrency} but received ${dto.currency}`,
        );
      }
    }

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

    await this.assertNoActiveCopy(schoolId, { ...dto, schoolId }, null, context);

    const entity = createFeeStructureEntity(context.tenantId, schoolId, dto, context.userId);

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

    return feeStructureEntityToDto(entity);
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

  /**
   * The family of each fee in `fees` (see `fee-families.ts`), from every fee
   * structure in their academic years, active or retired. One catalog read
   * per year, so a request builds it once and reuses it for every student.
   */
  async getFeeFamilies(
    schoolId: string,
    fees: ReadonlyArray<Pick<FeeStructureEntity, 'feeStructureId' | 'academicYear'>>,
    context: RequestContext,
  ): Promise<FeeFamilies> {
    const years = [...new Set(fees.map(fs => fs.academicYear).filter(Boolean))];
    const rows: FeeStructureEntity[] = [];
    for (const year of years) rows.push(...(await this.readCatalogForYear(schoolId, year, false, context)));
    return buildFeeFamilies(rows, fees.map(fs => fs.feeStructureId));
  }

  private async readCatalogForYear(
    schoolId: string,
    academicYear: string,
    activeOnly: boolean,
    context: RequestContext,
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
        activeOnly ? 'isActive = :isActive AND academicYear = :academicYear' : 'academicYear = :academicYear',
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
    );
    if (!existing) {
      throw new NotFoundException(`Fee structure ${feeStructureId} not found`);
    }
    if (existing.deletedAt) {
      throw new NotFoundException(`Fee structure ${feeStructureId} has been deleted`);
    }

    // Only fields whose value differs count. A client that sends the whole
    // form must not turn a rename into a new price version.
    const current = { ...existing, assignmentMode: existing.assignmentMode ?? 'grade' };
    const updateFields = Object.entries(dto).filter(
      ([key, v]) => key !== 'reason' && v !== undefined && !sameValue(v, (current as any)[key]),
    );
    if (updateFields.length === 0) return feeStructureEntityToDto(existing);

    const changedFields = updateFields.map(([k]) => k);
    const changes = Object.fromEntries(updateFields) as Partial<FeeStructureEntity>;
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

      // ---- Versioned update: create new entity + deactivate old one atomically ----
      const newId = uuid();
      const now = new Date().toISOString();
      const newEntity: FeeStructureEntity = {
        ...existing,
        ...changes,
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
              UpdateExpression: 'SET isActive = :false, updatedAt = :now, updatedBy = :userId',
              ConditionExpression: '#v = :currentVersion AND isActive = :true',
              ExpressionAttributeNames: { '#v': 'version' },
              ExpressionAttributeValues: {
                ':false': false,
                ':true': true,
                ':now': now,
                ':userId': context.userId,
                ':currentVersion': existing.version,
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
      '#v = :currentVersion',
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
  private async isReplaced(
    schoolId: string,
    fee: FeeStructureEntity,
    context: RequestContext,
  ): Promise<boolean> {
    const chain = await this.readVersionChain(schoolId, fee, context);
    return chain.some((v) => v.feeStructureId !== fee.feeStructureId && v.createdAt > fee.createdAt);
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
      if (fs.assignmentMode === 'opt_in') return false;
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
