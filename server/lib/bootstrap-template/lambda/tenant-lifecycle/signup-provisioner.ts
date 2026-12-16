/**
 * Public sign-up hand-off, provisioner side (sign-up and billing storage, open
 * question 1). Consumes `edforge.signup` / `SignupVerified`, which the sign-up
 * approval function emits after its transaction commits, and creates the
 * tenant through the existing `POST /tenants` with a machine client, so SBT's
 * registration record and the onboarding event stay as they are.
 *
 * Guarantees, each covered by a spec:
 * - Nothing is created unless the SIGNUP row itself says `email_verified` with
 *   a `verifiedAt`. The event is only a trigger; the row is re-read here, and
 *   the school name, e-mail, country and archetype come from the row, never
 *   from the event.
 * - The tenant id is derived from the sign-up id, so a re-delivered event asks
 *   for the same tenant and `POST /tenants` answering "already exists" counts
 *   as done. A retry can never create a second tenant.
 * - NV, to confirm in nonprod before this is wired live: how SBT's `POST
 *   /tenants` answers a repeated tenantId. The code treats 409 as "exists"; if
 *   it registers a second record instead, `createTenant` must look the tenant
 *   up first.
 * - Tier is always BASIC. The tenant tag is `production`: a trial tenant keeps
 *   the default-deny deprovision guard (D7.4), and no shared-types change is
 *   needed.
 * - A refusal emits `SignupProvisionRefused` for the sign-up consumer. This
 *   function never writes the platform table and never releases the school
 *   lock; the consumer decides.
 * - The Cognito invite sent later by the tenant provisioner is not a second
 *   verification.
 */
import { createHash } from 'crypto';
import { PermanentFailure, normalizeArchetype } from './sbt-lifecycle';

export const SIGNUP_SOURCE = 'edforge.signup';
export const SIGNUP_VERIFIED_DETAIL_TYPE = 'SignupVerified';
export const SIGNUP_REFUSED_DETAIL_TYPE = 'SignupProvisionRefused';

export interface SignupRow {
  status?: string;
  verifiedAt?: string;
  schoolName?: string;
  contactEmail?: string;
  country?: string;
  archetype?: string;
}

export interface CreateTenantBody {
  tenantId: string;
  signupId: string;
  tenantName: string;
  tier: 'BASIC';
  email: string;
  country: string;
  archetype: string;
  tenantTag: 'production';
  useFederation: false;
}

export type CreateTenantResult = { status: 'created' } | { status: 'exists' };

/** The one status the data model lane's approval function leaves on the row before it emits SignupVerified. */
export const VERIFIED_STATUS = 'email_verified';
/** Statuses that mean the row may not have caught up yet, or the sign-up is still in flight: retry, never refuse. */
const NOT_YET_STATUSES = ['pending_verify', 'pending_approval', 'approved'];

export interface SignupDeps {
  /** Must be a strongly consistent read: the event fires right after the approval transaction commits. */
  getSignup(signupId: string): Promise<SignupRow | undefined>;
  createTenant(body: CreateTenantBody): Promise<CreateTenantResult>;
  emitRefusal(detail: { signupId: string; reason: string }): Promise<void>;
  alertOperator(subject: string, body: Record<string, unknown>): Promise<void>;
}

/** Deterministic UUID-shaped tenant id for a sign-up id, so retries ask for the same tenant. */
export function tenantIdForSignup(signupId: string): string {
  const h = createHash('sha256').update(`edforge-signup-tenant:${signupId}`).digest('hex');
  const variant = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

export function buildCreateTenantBody(signupId: string, row: SignupRow): CreateTenantBody {
  const email = String(row.contactEmail ?? '').trim().toLowerCase();
  const tenantName = String(row.schoolName ?? '').trim();
  const country = String(row.country ?? '').trim().toUpperCase();
  if (!email) throw new PermanentFailure('sign-up has no contact email');
  if (!tenantName) throw new PermanentFailure('sign-up has no school name');
  if (!country) throw new PermanentFailure('sign-up has no country');
  return {
    tenantId: tenantIdForSignup(signupId),
    signupId,
    tenantName,
    tier: 'BASIC',
    email,
    country,
    archetype: normalizeArchetype(row.archetype),
    tenantTag: 'production',
    useFederation: false,
  };
}

export async function provisionVerifiedSignup(deps: SignupDeps, detail: { signupId?: unknown }): Promise<'created' | 'exists' | 'refused'> {
  const signupId = String(detail.signupId ?? '').trim();
  if (!signupId) throw new Error('SignupVerified event without signupId');
  try {
    const row = await deps.getSignup(signupId);
    if (!row) throw new PermanentFailure('sign-up not found');
    if (NOT_YET_STATUSES.includes(row.status ?? '') && !(row.status === VERIFIED_STATUS && row.verifiedAt)) {
      throw new Error(`sign-up is not verified yet (status '${row.status}'); retrying`);
    }
    if (row.status !== VERIFIED_STATUS || !row.verifiedAt) {
      throw new PermanentFailure(`sign-up is not email-verified (status '${row.status ?? ''}')`);
    }
    const result = await deps.createTenant(buildCreateTenantBody(signupId, row));
    return result.status;
  } catch (err) {
    if (!(err instanceof PermanentFailure)) throw err;
    await deps.emitRefusal({ signupId, reason: err.message });
    await deps.alertOperator(`[EdForge] Sign-up provisioning refused: ${signupId}`, { signupId, reason: err.message }).catch(() => undefined);
    return 'refused';
  }
}
