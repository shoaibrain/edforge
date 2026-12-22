/**
 * Tenants Service - Tenant management for Identity Service
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { tenantPoolDirectory } from '@app/auth';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import {
  Tenant,
} from '../common/entities/tenant.entity';
import { School } from '../common/entities/school.entity';
import { AcademicYear } from '../common/entities/academic-year.entity';
import {
  WorkspaceSettings,
  createDefaultWorkspaceSettings,
} from '../common/entities/workspace-settings.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import type {
  UpdateTenantDto,
  TenantResponseDto,
  TenantLookupResponseDto,
  UpdateWorkspaceSettingsDto,
  WorkspaceSettingsResponseDto,
  WorkspaceLockHolder,
  FieldLockViolation,
} from '@aibrains/shared-types';
import { classifyWorkspaceUpdate, coerceAttendancePolicy } from '@aibrains/shared-types';

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** What the sign-in page needs before a user signs in (#1785). Holds no tenant data. */
export interface SignInConfig {
  userPoolId: string;
  appClientId: string;
  region: string;
  migrating: boolean;
}

@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityEvents: IdentityEventsService,
  ) {}

  /**
   * Get tenant by ID
   */
  async getTenant(tenantId: string, context: RequestContext): Promise<TenantResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const tenant = await this.dynamoDBClient.getItem<Tenant>(
      client,
      tenantId,
      EntityKeyBuilder.tenantMetadata()
    );

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    return this.toTenantResponse(tenant);
  }

  /**
   * Lookup tenant by subdomain (public endpoint, uses system client)
   */
  async lookupBySubdomain(subdomain: string): Promise<TenantLookupResponseDto> {
    const client = this.dynamoDBClient.getSystemClient();
    const result = await this.dynamoDBClient.queryGSI<Tenant>(
      client,
      'GSI1',
      GSIKeyBuilder.subdomain(subdomain),
      'TENANT',
      'eq',
      undefined,
      undefined,
      undefined,
      1
    );

    if (result.items.length === 0) {
      throw new NotFoundException('Tenant not found');
    }

    const tenant = result.items[0];

    return {
      tenantId: tenant.tenantId,
      name: tenant.name,
      subdomain: tenant.subdomain,
      tier: tenant.tier,
      status: tenant.status,
      branding: tenant.branding,
    };
  }

  /**
   * Public: the user pool and app client a school signs in with (#1785). A
   * subdomain with no tenant, and a tenant still on the shared pool, both get
   * the shared pool, so the answer says no more about a tenant's existence
   * than `lookup` already does.
   */
  async signInConfig(subdomain: unknown): Promise<SignInConfig> {
    const slug = String(subdomain ?? '').trim().toLowerCase();
    if (!SUBDOMAIN.test(slug)) throw new BadRequestException('subdomain is invalid');
    const result = await this.dynamoDBClient.queryGSI<Tenant>(
      this.dynamoDBClient.getSystemClient(),
      'GSI1',
      GSIKeyBuilder.subdomain(slug),
      'TENANT',
      'eq',
      undefined,
      undefined,
      undefined,
      1
    );
    const tenantId = result.items[0]?.tenantId;
    const pool = await tenantPoolDirectory().poolFor(tenantId ?? '');
    return {
      userPoolId: pool.userPoolId,
      appClientId: pool.appClientId,
      region: process.env.AWS_REGION ?? '',
      migrating: pool.migrating === true,
    };
  }

  /**
   * Update tenant
   */
  async updateTenant(
    tenantId: string,
    updateDto: UpdateTenantDto,
    context: RequestContext
  ): Promise<TenantResponseDto> {
    if (updateDto.status !== undefined) {
      throw new ForbiddenException('Tenant status is operator-controlled and cannot be changed through this endpoint');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const tenant = await this.dynamoDBClient.getItem<Tenant>(
      client,
      tenantId,
      EntityKeyBuilder.tenantMetadata()
    );

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    if (updateDto.name) {
      updates.push('#name = :name');
      values[':name'] = updateDto.name;
      names['#name'] = 'name';
    }

    if (updateDto.contactEmail) {
      updates.push('contactEmail = :contactEmail');
      values[':contactEmail'] = updateDto.contactEmail;
    }

    if (updateDto.contactPhone !== undefined) {
      updates.push('contactPhone = :contactPhone');
      values[':contactPhone'] = updateDto.contactPhone;
    }

    if (updateDto.address) {
      updates.push('address = :address');
      values[':address'] = updateDto.address;
    }

    if (updateDto.branding) {
      updates.push('branding = :branding');
      values[':branding'] = updateDto.branding;
    }

    if (updates.length === 0) {
      return this.toTenantResponse(tenant);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';

    const updatedTenant = await this.dynamoDBClient.updateItem<Tenant>(
      client,
      tenantId,
      EntityKeyBuilder.tenantMetadata(),
      `SET ${updates.join(', ')}`,
      values,
      undefined,
      names
    );

    // P0.15 audit — structured JSON line for CloudWatch Logs Insights filter
    // `{ $.audit.action = "TENANT_UPDATED" }`. Captures the fields that
    // changed so a parent-dispute triage can reconstruct the before/after.
    this.logger.log(
      `AUDIT ${JSON.stringify({
        audit: {
          action: 'TENANT_UPDATED',
          actor: context.userId,
          tenantId,
          fieldsChanged: Object.keys(updateDto),
          at: values[':updatedAt'],
        },
      })}`,
    );

    return this.toTenantResponse(updatedTenant);
  }

  /**
   * Get workspace settings (lazy-creates defaults if not found).
   *
   * When the workspace is locked, enriches the response with `lockHolders`
   * — the list of (school, active-year) pairs that are currently holding
   * the lock. Empty when unlocked (no extra DDB calls on the hot path).
   */
  async getWorkspaceSettings(
    tenantId: string,
    context: RequestContext,
  ): Promise<WorkspaceSettingsResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const settings = await this.dynamoDBClient.getItem<WorkspaceSettings>(client, tenantId, EntityKeyBuilder.workspaceSettings());
    return this.workspaceSettingsResponse(client, tenantId, context, settings, () =>
      this.dynamoDBClient.getItem<Tenant>(client, tenantId, EntityKeyBuilder.tenantMetadata()),
    );
  }

  /** Lazy-creates defaults when the tenant has no settings row; `tenantRow` reads the tenant only then. */
  private async workspaceSettingsResponse(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    context: RequestContext,
    found: WorkspaceSettings | null | undefined,
    tenantRow: () => Promise<Tenant | null | undefined>,
  ): Promise<WorkspaceSettingsResponseDto> {
    let settings = found;
    if (!settings) {
      const tenant = await tenantRow();
      const orgName = tenant?.name || 'My Organization';
      const country = tenant?.country || tenant?.address?.country;
      const archetype = tenant?.archetype;

      settings = createDefaultWorkspaceSettings(tenantId, orgName, context.userId, country, archetype);
      await this.dynamoDBClient.putItem(client, settings);
      this.logger.log(`Created default workspace settings for tenant: ${tenantId}`);
    }

    // Only resolve lockHolders when the workspace is actually locked — saves
    // two DDB round-trips per read on the majority path (tenants without an
    // active year).
    const lockHolders = settings.isLocked
      ? await this.queryWorkspaceLockHolders(tenantId, context)
      : [];

    return this.toWorkspaceSettingsResponse(settings, lockHolders);
  }

  /**
   * The caller's own settings plus whether the tenant is tagged internal (never true for
   * production or an untagged tenant). The settings and tenant rows are read together, and
   * a lazy-create reuses the tenant row rather than reading it again.
   */
  async getMyWorkspaceSettings(
    tenantId: string,
    context: RequestContext,
  ): Promise<WorkspaceSettingsResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [found, tenant] = await Promise.all([
      this.dynamoDBClient.getItem<WorkspaceSettings>(client, tenantId, EntityKeyBuilder.workspaceSettings()),
      this.dynamoDBClient.getItem<Tenant>(client, tenantId, EntityKeyBuilder.tenantMetadata()).then(
        (row) => ({ row, read: true as const }),
        (err: unknown) => {
          this.logger.warn(`my settings: tenant tag unread, internal flag left false: ${err instanceof Error ? err.message : String(err)}`);
          return { row: undefined, read: false as const };
        },
      ),
    ]);
    const settings = await this.workspaceSettingsResponse(client, tenantId, context, found, () =>
      tenant.read ? Promise.resolve(tenant.row) : this.dynamoDBClient.getItem<Tenant>(client, tenantId, EntityKeyBuilder.tenantMetadata()),
    );
    return { ...settings, isInternalTenant: tenant.row?.tenantTag?.startsWith('internal-') === true };
  }

  /**
   * Query every (school, active-academic-year) pair for the tenant. Used to
   * answer "which year on which school is keeping the workspace locked?"
   * so a multi-school tenant admin can act decisively.
   *
   * Two DDB calls regardless of school count:
   *   1. all ACADEMIC_YEAR rows under tenantId filtered by status=active
   *   2. all SCHOOL rows under tenantId (for name enrichment)
   *
   * Best-effort — returns [] on any failure so a transient DDB hiccup does
   * not break the settings page. A stale empty list is a strictly better
   * UX than a 500.
   */
  private async queryWorkspaceLockHolders(
    tenantId: string,
    context: RequestContext,
  ): Promise<WorkspaceLockHolder[]> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      const [yearsResult, schoolsResult] = await Promise.all([
        this.dynamoDBClient.query<AcademicYear>(
          client,
          tenantId,
          'SCHOOL#',
          'entityType = :et AND #s = :active',
          { ':et': 'ACADEMIC_YEAR', ':active': 'active' },
          { '#s': 'status' },
        ),
        this.dynamoDBClient.query<School>(
          client,
          tenantId,
          'SCHOOL#',
          'entityType = :et',
          { ':et': 'SCHOOL' },
        ),
      ]);

      const schoolNameById = new Map<string, string>();
      for (const school of schoolsResult.items) {
        schoolNameById.set(school.schoolId, school.name);
      }

      return yearsResult.items.map((year) => ({
        schoolId: year.schoolId,
        schoolName: schoolNameById.get(year.schoolId) ?? year.schoolId,
        yearId: year.yearId,
        yearName: year.name,
      }));
    } catch (err) {
      this.logger.warn(
        `Failed to resolve workspace lock holders for tenant ${tenantId}: ${(err as Error).message}. Returning empty list.`,
      );
      return [];
    }
  }

  /**
   * Reduce an `UpdateWorkspaceSettingsDto` to the set of fields whose
   * proposed value actually differs from the current value. Used before
   * governance classification so a client that round-trips the full
   * settings object (preserving unchanged fields) does not trip the lock
   * on every PATCH.
   *
   * Only the three known sections (`regional`, `branding`, `policies`) are
   * inspected. Strict `!==` comparison is safe because every field in
   * these sections is a primitive (string | boolean) — there are no
   * nested objects/arrays that would require deep-equality.
   */
  private computeEffectiveDiff(
    updateDto: UpdateWorkspaceSettingsDto,
    current: WorkspaceSettingsResponseDto,
  ): Record<string, unknown> {
    const sections = ['regional', 'branding', 'policies'] as const;
    const diff: Record<string, Record<string, unknown>> = {};
    for (const section of sections) {
      const proposed = (updateDto as Record<string, unknown>)[section];
      if (!proposed || typeof proposed !== 'object') continue;
      const currentSection =
        ((current as unknown as Record<string, unknown>)[section] as
          | Record<string, unknown>
          | undefined) ?? {};
      const sectionDiff: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(proposed as Record<string, unknown>)) {
        if (value === undefined) continue;
        if (value !== currentSection[key]) {
          sectionDiff[key] = value;
        }
      }
      if (Object.keys(sectionDiff).length > 0) {
        diff[section] = sectionDiff;
      }
    }
    return diff;
  }

  /**
   * Confirm workspace settings — sets workspaceConfirmedAt timestamp.
   * Idempotent: calling again updates the timestamp but doesn't error.
   */
  async confirmWorkspaceSettings(
    tenantId: string,
    context: RequestContext,
  ): Promise<{ confirmed: true; workspaceConfirmedAt: string }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    await this.dynamoDBClient.updateItem<WorkspaceSettings>(
      client,
      tenantId,
      EntityKeyBuilder.workspaceSettings(),
      'SET workspaceConfirmedAt = :confirmedAt, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc',
      {
        ':confirmedAt': now,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
      },
      undefined,
      { '#version': 'version' },
    );

    this.logger.log(`Workspace settings confirmed for tenant: ${tenantId}`);

    return { confirmed: true, workspaceConfirmedAt: now };
  }

  /**
   * Complete onboarding — sets onboardingCompletedAt timestamp.
   * Also sets workspaceConfirmedAt if not already set.
   * Idempotent: calling again updates the timestamp but doesn't error.
   */
  async completeOnboarding(
    tenantId: string,
    context: RequestContext,
  ): Promise<{ completed: true; onboardingCompletedAt: string }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    await this.dynamoDBClient.updateItem<WorkspaceSettings>(
      client,
      tenantId,
      EntityKeyBuilder.workspaceSettings(),
      'SET onboardingCompletedAt = :completedAt, workspaceConfirmedAt = if_not_exists(workspaceConfirmedAt, :completedAt), updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc',
      {
        ':completedAt': now,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
      },
      undefined,
      { '#version': 'version' },
    );

    this.logger.log(`Onboarding completed for tenant: ${tenantId}`);

    return { completed: true, onboardingCompletedAt: now };
  }

  /**
   * Update workspace settings (partial update)
   */
  async updateWorkspaceSettings(
    tenantId: string,
    updateDto: UpdateWorkspaceSettingsDto,
    context: RequestContext,
  ): Promise<WorkspaceSettingsResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Ensure settings exist (lazy-create). This also populates `lockHolders`
    // so the error payload can tell the admin which school+year is blocking.
    const current = await this.getWorkspaceSettings(tenantId, context);

    // Sprint B defense-in-depth — reduce the update DTO to fields whose
    // proposed value actually DIFFERS from the stored value. Without this,
    // a client that round-trips a full `regional` object back to the API
    // (which is what the shell app does today to preserve history) trips
    // the lock on every PATCH, even when the user is only editing an
    // always-editable field. "No-op" keys are filtered out BEFORE the
    // governance classifier runs.
    const effectiveDiff = this.computeEffectiveDiff(updateDto, current);

    // Per-field governance check (Sprint B). Replaces the prior blanket
    // "if isLocked, throw 403" gate with a field-class-aware check so
    // display-only fields (locale, date format, number format) remain
    // editable even when data-integrity-critical fields (currency,
    // calendar system, timezone, week start) are locked.
    const violations: FieldLockViolation[] = classifyWorkspaceUpdate(
      effectiveDiff,
      current.isLocked,
    );
    if (violations.length > 0) {
      // Enrich with lockHolders when the blocker is academic-year state so
      // the client can render "blocked by <year> on <school>" verbatim.
      const enrichedViolations = violations.map((v) =>
        v.class === 'locked_during_active_year' && current.lockHolders?.length
          ? {
              ...v,
              heldBy: current.lockHolders,
            }
          : v,
      );
      this.logger.warn(
        `AUDIT ${JSON.stringify({
          audit: {
            action: 'WORKSPACE_SETTINGS_PATCH_BLOCKED',
            actor: context.userId,
            tenantId,
            violations: violations.map((v) => ({ field: v.field, class: v.class })),
          },
        })}`,
      );
      // `details.violations` — the global exception filter
      // (libs/exceptions/src/global-exception.filter.ts) passes `details`
      // through verbatim in the response; a top-level `violations` field
      // on the exception response gets silently stripped. Keep it inside
      // `details` so per-field error routing works on the client.
      throw new ForbiddenException({
        message: 'Field lock violation',
        details: { violations: enrichedViolations },
      });
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    if (updateDto.regional) {
      // Merge partial regional with existing
      const merged = { ...current.regional, ...updateDto.regional };
      updates.push('regional = :regional');
      values[':regional'] = merged;
    }

    if (updateDto.branding) {
      const merged = { ...current.branding, ...updateDto.branding };
      updates.push('branding = :branding');
      values[':branding'] = merged;
    }

    if (updateDto.policies) {
      const merged = { ...current.policies, ...updateDto.policies };
      updates.push('policies = :policies');
      values[':policies'] = merged;
    }

    if (updateDto.features) {
      // Shallow merge: flips of individual flags don't wipe sibling flags
      // the caller did not include in the PATCH. Unknown keys are already
      // stripped by Zod via `featureFlagsSchema.strict()`.
      const merged = { ...(current.features ?? {}), ...updateDto.features };
      updates.push('features = :features');
      values[':features'] = merged;
    }

    if (updates.length === 0) {
      return current;
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';

    const updated = await this.dynamoDBClient.updateItem<WorkspaceSettings>(
      client,
      tenantId,
      EntityKeyBuilder.workspaceSettings(),
      `SET ${updates.join(', ')}`,
      values,
      undefined,
      names,
    );

    this.logger.log(`Workspace settings updated for tenant: ${tenantId}`);

    // A-WS2.T1: emit WorkspaceSettingsUpdated so subscribers (analytics
    // aggregator, finance, future consumers) can invalidate their caches.
    // publishEvent() is non-blocking + swallows errors — a failed emit
    // never fails the PATCH (cardinal rule).
    const changedSections: Array<'regional' | 'branding' | 'policies'> = [];
    if (updateDto.regional) changedSections.push('regional');
    if (updateDto.branding) changedSections.push('branding');
    if (updateDto.policies) changedSections.push('policies');
    void this.identityEvents.publishWorkspaceSettingsUpdated(tenantId, changedSections);

    // Carry lockHolders forward unchanged — a PATCH that succeeds cannot
    // have altered active-year state (that happens via academic-years).
    return this.toWorkspaceSettingsResponse(updated, current.lockHolders ?? []);
  }

  private toWorkspaceSettingsResponse(
    settings: WorkspaceSettings,
    lockHolders: WorkspaceLockHolder[] = [],
  ): WorkspaceSettingsResponseDto {
    const policies = typeof settings.policies === 'string'
      ? JSON.parse(settings.policies)
      : settings.policies;
    return {
      tenantId: settings.tenantId,
      regional: typeof settings.regional === 'string'
        ? JSON.parse(settings.regional)
        : settings.regional,
      branding: typeof settings.branding === 'string'
        ? JSON.parse(settings.branding)
        : settings.branding,
      // Coerce legacy stored policy values (daily/period/both) to the current
      // enum so the response never violates its own contract for old tenants.
      policies: {
        ...policies,
        defaultAttendancePolicy:
          coerceAttendancePolicy(policies?.defaultAttendancePolicy) ?? 'daily_presence',
      },
      features: settings.features,
      isLocked: settings.isLocked,
      lockReason: settings.lockReason,
      lockHolders,
      workspaceConfirmedAt: settings.workspaceConfirmedAt,
      onboardingCompletedAt: settings.onboardingCompletedAt,
      createdAt: settings.createdAt,
      updatedAt: settings.updatedAt,
    };
  }

  private toTenantResponse(tenant: Tenant): TenantResponseDto {
    return {
      tenantId: tenant.tenantId,
      name: tenant.name,
      subdomain: tenant.subdomain,
      contactEmail: tenant.contactEmail,
      contactPhone: tenant.contactPhone,
      address: tenant.address,
      tier: tenant.tier,
      status: tenant.status,
      country: tenant.country,
      archetype: tenant.archetype,
      features: tenant.features as any,
      limits: tenant.limits as any,
      branding: tenant.branding,
      schoolCount: tenant.schoolCount,
      userCount: tenant.userCount,
      studentCount: tenant.studentCount,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
    };
  }
}

