/**
 * Grading Policy Service
 *
 * Manages school-level grading policies (scale, category weights, rules).
 * Validates that category weights sum to 100% and grade scale ranges are contiguous.
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { v4 as uuid, v5 as uuidv5 } from 'uuid';
import { z, type ZodType } from 'zod';
import { DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage, type AcademicAuditEvent } from '@app/common-utils';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import {
  GradingPolicyEntity,
  createGradingPolicyEntity,
  defaultSelectionKey,
} from '../common/entities/grading-policy.entity';
import {
  EntityKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import { LetterGradeEntry, CategoryWeight } from '../common/entities/grade.entity';
import {
  GradingPolicyResponseDto,
  gradingPolicyEntityToDto,
} from '../common/mappers/grading-policy.mapper';
import {
  TenantMetadataReaderService,
} from '../common/services/tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import {
  getArchetypeDefaults,
  createGradingPolicySchema,
  updateGradingPolicySchema,
  letterGradeEntrySchema,
  type ArchetypeDefaults,
  type GradingSchemeType,
  type DivisionBand,
} from '@aibrains/shared-types';
import type { EffectiveGradeScale } from './grading-policy-math';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { rederiveLettersItem, rederiveLettersQueued } from './letter-rederive';

/**
 * PABSON terminal report cards grade by Division on aggregate percentage
 * (Saraswati's printed bands). Below the lowest band = Fail (no division).
 * P1.5a — kept here as the archetype-keyed seed; promote into ArchetypeDefaults
 * data when a second division-using archetype (e.g. CBS) lands.
 */
const PABSON_DIVISION_BANDS: DivisionBand[] = [
  { label: 'Distinction', minPercentage: 85 },
  { label: 'First Division', minPercentage: 65 },
  { label: 'Second Division', minPercentage: 50 },
  { label: 'Third Division', minPercentage: 40 },
];

export interface CreateGradingPolicyDto {
  schoolId: string;
  policyName: string;
  description?: string;
  gpaScale: '4.0' | '5.0';
  schemeType?: GradingSchemeType;
  divisions?: DivisionBand[];
  letterGrades: LetterGradeEntry[];
  categoryWeights: CategoryWeight[];
  dropLowestScores?: { categoryId: string; count: number }[];
  roundingRule: 'up' | 'down' | 'nearest';
  minimumPassingGrade: number;
  isDefault?: boolean;
}

export interface UpdateGradingPolicyDto {
  policyName?: string;
  description?: string;
  gpaScale?: '4.0' | '5.0';
  schemeType?: GradingSchemeType;
  divisions?: DivisionBand[];
  letterGrades?: LetterGradeEntry[];
  categoryWeights?: CategoryWeight[];
  dropLowestScores?: { categoryId: string; count: number }[];
  roundingRule?: 'up' | 'down' | 'nearest';
  minimumPassingGrade?: number;
  isDefault?: boolean;
  isActive?: boolean;
}

const schemeFields = { gpaScale: true, schemeType: true, divisions: true } as const;
const createSchemeSchema = createGradingPolicySchema.pick({ ...schemeFields, isDefault: true });
const updateSchemeSchema = updateGradingPolicySchema.pick({ ...schemeFields, isDefault: true, isActive: true });

// Older policies can omit the passing flag on ordinary bands.
const gradingScaleSchema = z.object({
  letterGrades: z.array(letterGradeEntrySchema.partial({ isPassing: true })).min(1),
});

function invalidPolicyFields(
  issues: ReadonlyArray<{ path: (string | number)[]; message: string; code: string }>,
  message = 'Check the grading policy fields',
): BadRequestException {
  const errors = issues.map(({ path, message, code }) => ({ path, message, code }));
  return new BadRequestException({
    code: 'INVALID_GRADING_POLICY_FIELDS',
    message,
    errors,
    meta: { fields: errors.map(({ path, message }) => ({ field: path.join('.') || 'body', message })) },
  });
}

function parsePolicyFields<T>(schema: ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success === false) throw invalidPolicyFields(parsed.error.issues);
  return parsed.data;
}

// Keep the original deterministic seed key for schools that already have it.
const DEFAULT_POLICY_NAMESPACE = '4f2a9c7e-3b6d-4e21-9a8f-1c0d5e7b2a64';

/** The id the app gives a school's first, archetype-seeded default policy. */
export const seedPolicyId = (schoolId: string) => uuidv5(`grading-policy-default:${schoolId}`, DEFAULT_POLICY_NAMESPACE);
const STANDARD_POLICY_NAME = 'Standard grading policy';

interface DefaultSelection {
  policyId: string;
  revision: string;
}

interface DefaultState {
  selection: DefaultSelection | null;
  legacyDefaults: GradingPolicyEntity[];
}

type PolicyWrite = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

function defaultConflict(): ConflictException {
  return new ConflictException({
    code: 'POLICY_DEFAULT_CONFLICT',
    message: 'The default grading policy changed. Refresh and retry.',
  });
}

@Injectable()
export class GradingPolicyService {
  private readonly logger = new Logger(GradingPolicyService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    // ACAD-10.B01: optional only for specs that build the service bare; GradesModule provides it (module-wiring).
    @Optional() private readonly audit?: AcademicAuditService,
  ) {}

  private outboxInstance?: AcademicsOutbox;

  get outbox(): AcademicsOutbox {
    return (this.outboxInstance ??= new AcademicsOutbox(this.dynamoDBClient));
  }

  set outbox(outbox: AcademicsOutbox) {
    this.outboxInstance = outbox;
  }

  /** ACAD-4.B06: the re-derivation item for a write that changes the school's default bands, when the flag is on. */
  private async rederiveItem(tenantId: string, schoolId: string, policyId: string, changesBands: boolean) {
    return changesBands && (await rederiveLettersQueued(tenantId)) ? rederiveLettersItem(tenantId, { schoolId, policyId }) : undefined;
  }

  /**
   * Create a new grading policy for a school
   */
  async createGradingPolicy(
    dto: CreateGradingPolicyDto,
    context: RequestContext,
  ): Promise<GradingPolicyResponseDto> {
    const scheme = parsePolicyFields(createSchemeSchema, dto);
    this.logger.debug(
      `createGradingPolicy: entry, schoolId=${dto.schoolId}, isDefault=${dto.isDefault ?? false}, scaleEntries=${dto.letterGrades?.length ?? 0}, categoryWeights=${dto.categoryWeights?.length ?? 0}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Validate grading scale ranges
    this.validateGradingScale(dto.letterGrades);

    // Validate category weights sum to 100
    this.validateCategoryWeights(dto.categoryWeights);

    const policyId = uuid();
    const isDefault = dto.isDefault ?? false;

    const entity = createGradingPolicyEntity(
      context.tenantId,
      policyId,
      dto.schoolId,
      {
        policyName: dto.policyName,
        description: dto.description,
        gpaScale: scheme.gpaScale,
        schemeType: scheme.schemeType,
        divisions: scheme.divisions,
        letterGrades: dto.letterGrades,
        categoryWeights: dto.categoryWeights,
        dropLowestScores: dto.dropLowestScores,
        roundingRule: dto.roundingRule,
        minimumPassingGrade: dto.minimumPassingGrade,
        isDefault,
        createdBy: context.userId,
      },
    );

    if (entity.isDefault) {
      const state = await this.readDefaultState(client, context.tenantId, dto.schoolId);
      const rederive = await this.rederiveItem(context.tenantId, dto.schoolId, entity.policyId, true);
      await this.commitDefault(client, context, dto.schoolId, entity.policyId, state, this.putPolicy(entity), rederive && [this.outbox.transactPut(rederive)], policyEvent(entity, 'GRADING_POLICY_CREATED'));
      if (rederive) await this.outbox.dispatch(rederive);
    } else if (this.audit) {
      await this.audit.put(client, context, entity, undefined, policyEvent(entity, 'GRADING_POLICY_CREATED'));
    } else {
      await this.dynamoDBClient.putItem(client, entity);
    }

    this.logger.log(`Grading policy created: ${dto.policyName} (${policyId}) for school ${dto.schoolId}`);
    this.logger.debug(
      `createGradingPolicy: completed, policyId=${policyId}, schoolId=${dto.schoolId}`,
    );

    this.eventsService.publishGradingPolicyCreated(
      context.tenantId, policyId, dto.schoolId, dto.policyName,
    ).catch(err => this.logger.error('Failed to publish GradingPolicyCreated event', err));

    return gradingPolicyEntityToDto(entity);
  }

  /**
   * Get a grading policy by ID
   */
  async getGradingPolicy(
    policyId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<GradingPolicyResponseDto> {
    this.logger.debug(
      `getGradingPolicy: entry, policyId=${policyId}, schoolId=${schoolId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const entity = await this.dynamoDBClient.getItem<GradingPolicyEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.gradingPolicy(schoolId, policyId),
    );

    if (!entity) {
      throw new NotFoundException(`Grading policy ${policyId} not found`);
    }

    this.logger.debug(
      `getGradingPolicy: found, policyId=${policyId}, schoolId=${schoolId}`,
    );

    return gradingPolicyEntityToDto(entity);
  }

  /**
   * Get the default grading policy for a school.
   * Returns the entity (not DTO) for internal use by grade calculation.
   * If no default policy exists, auto-creates a standard one.
   */
  async getDefaultPolicyEntity(
    schoolId: string,
    context: RequestContext,
  ): Promise<GradingPolicyEntity | null> {
    this.logger.debug(
      `getDefaultPolicyEntity: entry, schoolId=${schoolId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const existing = await this.queryActiveDefault(client, schoolId, context);
    if (existing) {
      this.logger.debug(
        `getDefaultPolicyEntity: found existing, schoolId=${schoolId}, policyId=${existing.policyId}`,
      );
      return existing;
    }

    // No default policy exists — auto-create one
    this.logger.debug(
      `getDefaultPolicyEntity: no default found, auto-creating for schoolId=${schoolId}`,
    );
    return this.ensureDefaultPolicy(schoolId, context);
  }

  /** Resolve the effective scale without creating rows from the grade overview read. */
  async getEffectiveGradeScale(schoolId: string, context: RequestContext): Promise<EffectiveGradeScale> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.queryActiveDefault(client, schoolId, context);
    if (existing) return existing;

    const archetype = await this.resolveTenantArchetype(context.tenantId);
    return { ...this.buildSeedFromArchetype(archetype), roundingRule: 'nearest' };
  }

  private async queryActiveDefault(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
  ): Promise<GradingPolicyEntity | null> {
    const selection = await this.readSelection(client, context.tenantId, schoolId);
    if (selection) return this.readSelectedPolicy(client, context.tenantId, schoolId, selection);

    const legacyDefaults = await this.readActivePolicies(client, context.tenantId, schoolId, true);
    return legacyDefaults.sort(comparePoliciesByName)[0] ?? null;
  }

  /** Lazily save the existing archetype's policy when the school has no default. */
  async ensureDefaultPolicy(
    schoolId: string,
    context: RequestContext,
  ): Promise<GradingPolicyEntity> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const state = await this.readDefaultState(client, context.tenantId, schoolId);
    if (state.selection) return this.readSelectedPolicy(client, context.tenantId, schoolId, state.selection);
    if (state.legacyDefaults.length > 0) return state.legacyDefaults[0];

    const archetype = await this.resolveTenantArchetype(context.tenantId);
    const seed = this.buildSeedFromArchetype(archetype);

    const seedId = seedPolicyId(schoolId);
    const existingSeed = await this.dynamoDBClient.getItem<GradingPolicyEntity>(
      client, context.tenantId, EntityKeyBuilder.gradingPolicy(schoolId, seedId), true,
    );
    // A school may have archived its original seed before default protection existed.
    const policyId = existingSeed ? uuid() : seedId;
    const entity = createGradingPolicyEntity(
      context.tenantId,
      policyId,
      schoolId,
      {
        policyName: seed.policyName,
        description: seed.description,
        gpaScale: seed.gpaScale,
        schemeType: seed.schemeType,
        divisions: seed.divisions,
        letterGrades: seed.letterGrades,
        categoryWeights: seed.categoryWeights,
        roundingRule: 'nearest',
        minimumPassingGrade: seed.minimumPassingGrade,
        isDefault: true,
        createdBy: context.userId,
      },
    );

    try {
      await this.commitDefault(client, context, schoolId, entity.policyId, state, this.putPolicy(entity));
    } catch (error) {
      if (error instanceof ConflictException) {
        const winner = await this.queryActiveDefault(client, schoolId, context);
        if (winner) return winner;
      }
      throw error;
    }

    this.logger.log(
      `Auto-created default grading policy for school ${schoolId}: ${policyId} ` +
      `(archetype=${archetype ?? 'UNKNOWN'} → ${seed.letterGrades.length} letters)`,
    );
    this.logger.debug(
      `ensureDefaultPolicy: completed, policyId=${policyId}, schoolId=${schoolId}`,
    );

    return entity;
  }

  /**
   * Resolves the tenant's `archetype` from the identity METADATA row via the
   * inlined reader's honest-degradation contract (`getArchetype`):
   *   - `undefined` for a genuinely-missing row (not-yet-provisioned tenant) →
   *     quiet degrade to the US-default seed;
   *   - **throws** on an infra/permission failure (AccessDenied, throttle,
   *     timeout) — logged at ERROR (NOT warn) so the smoke / log alarms catch a
   *     missing GetItem grant, then degraded so the operator GET still responds.
   * Mirrors the other four archetype callers (board-exams/courses/exams/
   * promotion-rules) — this path used to swallow infra errors at WARN, the last
   * instance of the 2026-06-04 GB2 silent-degradation class.
   */
  private resolveTenantArchetype(tenantId: string): Promise<string | undefined> {
    return resolveArchetypeOrDegrade(
      this.getTenantMetadataReader(),
      tenantId,
      this.logger,
      'falling back to US-default scale',
    );
  }

  /**
   * Module-level singleton — instantiates the local DDB-direct reader.
   *
   * Originally planned to use `@edforge/tenant-settings-resolver` (which
   * has an LRU + TTL cache + the same `getTenantMetadata()` helper), but
   * that package is `"private": true` (workspace-only, not on npm
   * registry). The academics Dockerfile copies only
   * `server/application/package.json` then runs `npm install`, which
   * can't resolve workspace symlinks (same publish-gate constraint as
   * AdminWeb per CLAUDE.md). We inline the reader instead — see
   * `tenant-metadata-reader.service.ts` for the comment block on why.
   */
  private getTenantMetadataReader(): TenantMetadataReaderService {
    if (!this._tenantMetadataReader) {
      this._tenantMetadataReader = new TenantMetadataReaderService();
    }
    return this._tenantMetadataReader;
  }
  private _tenantMetadataReader?: TenantMetadataReaderService;

  /**
   * Builds the seed-policy data from an ArchetypeDefaults profile. Returns
   * a default US-scale seed when archetype is unknown.
   *
   * Note on field-name translation: ArchetypeDefaults uses `minPct`/`maxPct`
   * (master-plan vocab); academics GradingPolicy uses
   * `minPercentage`/`maxPercentage` (Q1=outer-rename-only decision in D.1.1).
   * The translation happens here.
   */
  private buildSeedFromArchetype(archetype: string | undefined): {
    policyName: string;
    description: string;
    gpaScale: '4.0' | '5.0';
    schemeType: GradingSchemeType;
    divisions?: DivisionBand[];
    letterGrades: LetterGradeEntry[];
    categoryWeights: CategoryWeight[];
    minimumPassingGrade: number;
  } {
    let profile: ArchetypeDefaults | undefined;
    if (archetype) {
      try {
        profile = getArchetypeDefaults(archetype);
      } catch {
        profile = undefined;
      }
    }

    if (profile) {
      const gpaScaleStr: '4.0' | '5.0' = profile.gpaScale === 5.0 ? '5.0' : '4.0';
      // PABSON terminals are graded by Division; other archetypes keep letter+GPA.
      const isDivision = profile.archetype === 'PABSON';
      return {
        policyName: STANDARD_POLICY_NAME,
        description:
          `Default grading scale seeded from ${profile.archetype} archetype defaults ` +
          `(${isDivision ? 'Division scheme' : 'letter+GPA'}; ${profile.letterGrades.length} letters incl. ${
            profile.letterGrades.some((l) => l.letter === 'NG') ? '`NG`' : 'no terminal-fail sentinel'
          }).`,
        gpaScale: gpaScaleStr,
        schemeType: isDivision ? 'division' : 'letter_gpa',
        divisions: isDivision ? PABSON_DIVISION_BANDS : undefined,
        letterGrades: profile.letterGrades.map((l) => ({
          letter: l.letter,
          // Translate master-plan vocab → academics vocab (see comment above).
          minPercentage: l.minPct,
          maxPercentage: l.maxPct,
          gpaPoints: l.gpaPoints,
          isPassing: l.isPassing,
          isTerminalFail: l.isTerminalFail,
          displayName: l.displayName,
        })),
        categoryWeights: this.defaultCategoryWeights(),
        minimumPassingGrade: this.deriveMinimumPassing(profile),
      };
    }

    // US-default fallback (pre-D.1.3 behavior preserved when archetype unknown).
    return {
      policyName: STANDARD_POLICY_NAME,
      description: 'Default A-F grading scale with standard category weights',
      gpaScale: '4.0',
      schemeType: 'letter_gpa',
      letterGrades: [
        { letter: 'A', minPercentage: 90, maxPercentage: 100, gpaPoints: 4.0, isPassing: true },
        { letter: 'B', minPercentage: 80, maxPercentage: 89.99, gpaPoints: 3.0, isPassing: true },
        { letter: 'C', minPercentage: 70, maxPercentage: 79.99, gpaPoints: 2.0, isPassing: true },
        { letter: 'D', minPercentage: 60, maxPercentage: 69.99, gpaPoints: 1.0, isPassing: true },
        { letter: 'F', minPercentage: 0, maxPercentage: 59.99, gpaPoints: 0.0, isPassing: false },
      ],
      categoryWeights: this.defaultCategoryWeights(),
      minimumPassingGrade: 60,
    };
  }

  private defaultCategoryWeights(): CategoryWeight[] {
    return [
      { categoryId: 'tests', categoryName: 'Tests', weight: 30 },
      { categoryId: 'quizzes', categoryName: 'Quizzes', weight: 20 },
      { categoryId: 'homework', categoryName: 'Homework', weight: 20 },
      { categoryId: 'participation', categoryName: 'Participation', weight: 10 },
      { categoryId: 'projects', categoryName: 'Projects', weight: 20 },
    ];
  }

  /**
   * Lowest-passing letter's `minPct` → policy's `minimumPassingGrade`. For
   * PABSON CEHRD that's `D+` at 35; for GENERIC US that's `D` at 60. If no
   * `isPassing: true` row exists (shouldn't happen on a sane archetype),
   * returns 60 as a conservative default.
   */
  private deriveMinimumPassing(profile: ArchetypeDefaults): number {
    const passing = profile.letterGrades
      .filter((l) => l.isPassing)
      .map((l) => l.minPct);
    if (passing.length === 0) return 60;
    return Math.min(...passing);
  }

  /**
   * List grading policies for a school
   */
  async listGradingPolicies(
    schoolId: string,
    context: RequestContext,
  ): Promise<GradingPolicyResponseDto[]> {
    this.logger.debug(
      `listGradingPolicies: entry, schoolId=${schoolId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const active = await this.readActivePolicies(client, context.tenantId, schoolId);
    const selection = await this.readSelection(client, context.tenantId, schoolId);
    const current = selection
      ? await this.readSelectedPolicy(client, context.tenantId, schoolId, selection)
      : active.find(policy => policy.isDefault) ?? await this.ensureDefaultPolicy(schoolId, context);

    const policies = [current, ...active.filter(policy => policy.policyId !== current.policyId)];
    return policies
      .sort(comparePoliciesByName)
      .map(policy => gradingPolicyEntityToDto({ ...policy, isDefault: policy.policyId === current.policyId }));
  }

  /**
   * Update a grading policy
   */
  async updateGradingPolicy(
    policyId: string,
    schoolId: string,
    dto: UpdateGradingPolicyDto,
    context: RequestContext,
  ): Promise<GradingPolicyResponseDto> {
    const changes = { ...dto, ...parsePolicyFields(updateSchemeSchema, dto) };
    this.logger.debug(
      `updateGradingPolicy: entry, policyId=${policyId}, schoolId=${schoolId}, updatedFields=${Object.keys(dto).join(',')}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.gradingPolicy(schoolId, policyId);

    const existing = await this.dynamoDBClient.getItem<GradingPolicyEntity>(
      client,
      context.tenantId,
      entityKey,
      true,
    );

    if (!existing) {
      throw new NotFoundException(`Grading policy ${policyId} not found`);
    }

    if (existing.isDefault && existing.isActive && (changes.isDefault === false || changes.isActive === false)) {
      throw new BadRequestException({
        code: 'POLICY_DEFAULT_REQUIRED',
        message: 'Select another default grading policy before removing or deactivating this one.',
        meta: { fields: [{ field: changes.isActive === false ? 'isActive' : 'isDefault', message: 'Select another default grading policy first' }] },
      });
    }
    if (changes.isDefault === true && !(changes.isActive ?? existing.isActive)) {
      throw new BadRequestException({
        code: 'POLICY_DEFAULT_INACTIVE',
        message: 'Activate this policy before making it the default.',
        meta: { fields: [{ field: 'isActive', message: 'Activate this policy first' }] },
      });
    }

    // Validate if scale is being updated
    if (dto.letterGrades !== undefined) {
      this.validateGradingScale(dto.letterGrades);
    }

    // Validate if weights are being updated
    if (dto.categoryWeights) {
      this.validateCategoryWeights(dto.categoryWeights);
    }

    const now = new Date().toISOString();
    const hasVersion = existing.version !== undefined;
    const versionCondition = hasVersion
      ? 'version = :currentVersion' : 'attribute_exists(entityKey) AND attribute_not_exists(version)';
    const updateParts: string[] = [
      'updatedAt = :updatedAt',
      'updatedBy = :updatedBy',
      hasVersion ? 'version = version + :inc' : 'version = :inc',
    ];
    const expressionValues: Record<string, any> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
      ...(hasVersion && { ':currentVersion': existing.version }),
    };

    const fields: Array<{ key: keyof UpdateGradingPolicyDto; attr?: string }> = [
      { key: 'policyName' },
      { key: 'description' },
      { key: 'gpaScale' },
      { key: 'schemeType' },
      { key: 'divisions' },
      { key: 'letterGrades' },
      { key: 'categoryWeights' },
      { key: 'dropLowestScores' },
      { key: 'roundingRule' },
      { key: 'minimumPassingGrade' },
      { key: 'isDefault' },
      { key: 'isActive' },
    ];

    for (const field of fields) {
      const value = changes[field.key];
      if (value !== undefined) {
        const attrName = field.attr || (field.key as string);
        updateParts.push(`${attrName} = :${attrName}`);
        expressionValues[`:${attrName}`] = value;
      }
    }

    // Update GSI1SK if policyName changed
    if (dto.policyName) {
      updateParts.push('gsi1sk = :gsi1sk');
      expressionValues[':gsi1sk'] = `GRADEPOLICY#${dto.policyName.toUpperCase()}`;
    }

    const updateExpression = `SET ${updateParts.join(', ')}`;
    const policyUpdate = {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: updateExpression,
        ExpressionAttributeValues: expressionValues,
        ConditionExpression: versionCondition,
      },
    };
    const defaultAfter = changes.isDefault === true || (existing.isDefault && existing.isActive);
    const bandsChanged = (changes.isDefault === true && !existing.isDefault)
      || dto.letterGrades !== undefined || dto.minimumPassingGrade !== undefined;
    const rederive = await this.rederiveItem(context.tenantId, schoolId, policyId, defaultAfter && bandsChanged);
    const event = policyUpdateEvent(existing, changes);
    let updated: GradingPolicyEntity | null;
    if (changes.isDefault === true) {
      const state = await this.readDefaultState(client, context.tenantId, schoolId);
      await this.commitDefault(client, context, schoolId, policyId, state, policyUpdate, rederive && [this.outbox.transactPut(rederive)], event);
      updated = await this.dynamoDBClient.getItem<GradingPolicyEntity>(client, context.tenantId, entityKey, true);
      if (!updated) throw new NotFoundException(`Grading policy ${policyId} not found`);
    } else if (rederive) {
      await this.transact(client, context, [policyUpdate, this.outbox.transactPut(rederive)], event);
      updated = await this.dynamoDBClient.getItem<GradingPolicyEntity>(client, context.tenantId, entityKey, true);
      if (!updated) throw new NotFoundException(`Grading policy ${policyId} not found`);
    } else if (this.audit) {
      updated = await this.audit.update<GradingPolicyEntity>(
        client, context, entityKey, updateExpression, expressionValues, versionCondition, undefined, event,
      );
    } else {
      updated = await this.dynamoDBClient.updateItem<GradingPolicyEntity>(
        client, context.tenantId, entityKey, updateExpression, expressionValues, versionCondition,
      );
    }
    if (rederive) await this.outbox.dispatch(rederive);

    this.logger.log(`Grading policy updated: ${policyId}`);
    this.logger.debug(
      `updateGradingPolicy: completed, policyId=${policyId}, schoolId=${schoolId}`,
    );

    this.eventsService.publishGradingPolicyUpdated(
      context.tenantId, policyId, schoolId, Object.keys(dto),
    ).catch(err => this.logger.error('Failed to publish GradingPolicyUpdated event', err));

    return gradingPolicyEntityToDto(updated);
  }

  private validateGradingScale(scale: LetterGradeEntry[]): void {
    parsePolicyFields(gradingScaleSchema, { letterGrades: scale });

    const invalidBand = (message: string, path: (string | number)[] = ['letterGrades']) =>
      invalidPolicyFields([{ path, message, code: 'custom' }], message);

    const bands = scale.map((entry, index) => ({ entry, index }));
    for (const { entry, index } of bands) {
      if (entry.minPercentage > entry.maxPercentage) {
        throw invalidBand('The minimum percentage must be at or below the maximum', ['letterGrades', index, 'minPercentage']);
      }
      if (entry.isTerminalFail && entry.isPassing !== false) {
        throw invalidBand('A terminal-fail letter must be marked as failing', ['letterGrades', index, 'isPassing']);
      }
    }

    const terminalBands = bands.filter(({ entry }) => entry.isTerminalFail);
    if (terminalBands.length > 1) {
      throw invalidBand('A grading scale can have only one terminal-fail (NG) letter', ['letterGrades', terminalBands[1].index, 'isTerminalFail']);
    }

    const numericBands = bands.filter(({ entry }) => !entry.isTerminalFail)
      .sort((a, b) => a.entry.minPercentage - b.entry.minPercentage);
    if (numericBands.length === 0) {
      throw invalidBand('Grading scale must have at least one numeric band');
    }
    if (numericBands[0].entry.minPercentage > 0) {
      throw invalidBand('Grading scale must start at 0%', ['letterGrades', numericBands[0].index, 'minPercentage']);
    }
    const last = numericBands[numericBands.length - 1];
    if (last.entry.maxPercentage < 100) {
      throw invalidBand('Grading scale must cover up to 100%', ['letterGrades', last.index, 'maxPercentage']);
    }

    for (let i = 1; i < numericBands.length; i++) {
      const previous = numericBands[i - 1].entry;
      const next = numericBands[i];
      const path = ['letterGrades', next.index, 'minPercentage'];
      if (previous.maxPercentage >= next.entry.minPercentage) {
        throw invalidBand('Grading scale overlap between numeric bands', path);
      }
      if (next.entry.minPercentage - previous.maxPercentage > 1) {
        throw invalidBand('Gap in grading scale between numeric bands', path);
      }
    }
  }

  /**
   * Validate that category weights sum to 100%
   */
  private validateCategoryWeights(weights: CategoryWeight[]): void {
    if (!weights || weights.length === 0) {
      throw new BadRequestException('At least one category weight is required');
    }

    const total = weights.reduce((sum, w) => sum + w.weight, 0);
    if (Math.abs(total - 100) > 0.01) {
      throw new BadRequestException(
        `Category weights must sum to 100% (currently ${total}%)`,
      );
    }
  }

  private readSelection(client: DynamoDBDocumentClient, tenantId: string, schoolId: string) {
    return this.dynamoDBClient.getItem<DefaultSelection>(client, tenantId, defaultSelectionKey(schoolId), true);
  }

  private async readSelectedPolicy(
    client: DynamoDBDocumentClient, tenantId: string, schoolId: string, selection: DefaultSelection,
  ): Promise<GradingPolicyEntity> {
    let current = selection;
    for (let attempt = 0; attempt < 3; attempt++) {
      const policy = await this.dynamoDBClient.getItem<GradingPolicyEntity>(
        client, tenantId, EntityKeyBuilder.gradingPolicy(schoolId, current.policyId), true,
      );
      if (policy?.isActive && policy.isDefault) return policy;
      const latest = await this.readSelection(client, tenantId, schoolId);
      if (!latest || latest.revision === current.revision) break;
      current = latest;
    }
    throw defaultConflict();
  }

  private readActivePolicies(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, defaultsOnly = false) {
    return queryEveryPage<GradingPolicyEntity>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.query<GradingPolicyEntity>(
        client, tenantId, `GRADEPOLICY#${schoolId}#`,
        defaultsOnly ? 'isActive = :true AND isDefault = :true' : 'isActive = :true',
        { ':true': true }, undefined, limit, startKey, true,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private async readDefaultState(client: DynamoDBDocumentClient, tenantId: string, schoolId: string): Promise<DefaultState> {
    const selection = await this.readSelection(client, tenantId, schoolId);
    const legacyDefaults = selection ? [] : await this.readActivePolicies(client, tenantId, schoolId, true);
    return { selection, legacyDefaults: legacyDefaults.sort(comparePoliciesByName) };
  }

  private putPolicy(entity: GradingPolicyEntity): PolicyWrite {
    return {
      Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' },
    };
  }

  /** ACAD-10.B01 — `items`, with the audit row when an event is given and `acadAuditCoverage` is on. */
  private async transact(client: DynamoDBDocumentClient, context: RequestContext, items: PolicyWrite[], event?: AcademicAuditEvent): Promise<void> {
    if (event && this.audit) await this.audit.transact(client, context, items, [event]);
    else await this.dynamoDBClient.transactWrite(client, items);
  }

  private async commitDefault(
    client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, policyId: string,
    state: DefaultState, policyWrite: PolicyWrite, extra: PolicyWrite[] = [], event?: AcademicAuditEvent,
  ): Promise<void> {
    const { tenantId, userId } = context;
    const tableName = this.dynamoDBClient.getTableName();
    const { selection, legacyDefaults } = state;
    const oldIds = (selection ? [selection.policyId] : legacyDefaults.map(policy => policy.policyId))
      .filter(id => id !== policyId);
    if (oldIds.length > 98 - extra.length) throw defaultConflict();

    // The selector serializes switches, including the race to set a school's first default.
    // It uses a new revision on every write so even A → B → A invalidates a stale attempt.
    const putSelection: PolicyWrite = {
      Put: {
        TableName: tableName,
        Item: { tenantId, entityKey: defaultSelectionKey(schoolId), policyId, revision: uuid() },
        ...(selection
          ? {
              ConditionExpression: '#revision = :previous',
              ExpressionAttributeNames: { '#revision': 'revision' },
              ExpressionAttributeValues: { ':previous': selection.revision },
            }
          : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
      },
    };
    const now = new Date().toISOString();
    const demotions = oldIds.map(id => ({
      Update: {
        TableName: tableName,
        Key: { tenantId, entityKey: EntityKeyBuilder.gradingPolicy(schoolId, id) },
        UpdateExpression: 'SET isDefault = :no, updatedAt = :now, updatedBy = :actor, version = if_not_exists(version, :zero) + :inc',
        ExpressionAttributeValues: { ':no': false, ':now': now, ':actor': userId, ':zero': 0, ':inc': 1 },
        ConditionExpression: 'attribute_exists(entityKey)',
      },
    }));

    try {
      await this.transact(client, context, [putSelection, policyWrite, ...demotions, ...extra], event);
    } catch (error) {
      const cancelled = error as { name?: string; CancellationReasons?: { Code?: string }[] };
      if (
        cancelled.name === 'TransactionConflictException' ||
        (cancelled.name === 'TransactionCanceledException' &&
          cancelled.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed' || reason.Code === 'TransactionConflict'))
      ) {
        throw defaultConflict();
      }
      throw error;
    }
  }
}

export function comparePoliciesByName(a: GradingPolicyEntity, b: GradingPolicyEntity): number {
  return a.gsi1sk < b.gsi1sk ? -1 : a.gsi1sk > b.gsi1sk ? 1 : 0;
}

const POLICY_FIELDS = [
  'policyName', 'gpaScale', 'schemeType', 'letterGrades', 'categoryWeights', 'dropLowestScores',
  'roundingRule', 'minimumPassingGrade', 'isDefault', 'isActive',
] as const;

/** ACAD-10.B01 — the audit event of a grading policy created. */
function policyEvent(entity: GradingPolicyEntity, action: string): AcademicAuditEvent {
  return {
    schoolId: entity.schoolId,
    action,
    target: { type: 'GradingPolicy', id: entity.entityKey },
    after: Object.fromEntries(POLICY_FIELDS.filter((f) => entity[f] !== undefined).map((f) => [f, entity[f]])),
  };
}

/** ACAD-10.B01 — the audit event of a grading policy changed: the changed policy fields, before and after. */
function policyUpdateEvent(existing: GradingPolicyEntity, changes: Partial<Record<(typeof POLICY_FIELDS)[number], unknown>>): AcademicAuditEvent {
  const fields = POLICY_FIELDS.filter((f) => changes[f] !== undefined);
  return {
    schoolId: existing.schoolId,
    action: changes.isActive === false ? 'GRADING_POLICY_DEACTIVATED' : 'GRADING_POLICY_UPDATED',
    target: { type: 'GradingPolicy', id: existing.entityKey },
    before: Object.fromEntries(fields.map((f) => [f, existing[f] ?? null])),
    after: Object.fromEntries(fields.map((f) => [f, changes[f]])),
  };
}
