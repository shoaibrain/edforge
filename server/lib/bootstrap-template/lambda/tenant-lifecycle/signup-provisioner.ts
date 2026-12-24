/**
 * Public sign-up hand-off, provisioner side (sign-up and billing storage, open
 * question 1). Consumes `edforge.signup` / `SignupApproved`, which the sign-up
 * approval function emits after its transaction commits, and registers the
 * tenant through `POST /tenant-registrations` with a machine client, the same
 * path AdminWeb uses, so SBT's registration record and the onboarding event
 * stay as they are. (`POST /tenants` is IAM-authorized in SBT and reserved for
 * its own registration service; a machine token gets 403 there.)
 *
 * Guarantees, each covered by a spec:
 * - Nothing is created unless the SIGNUP row itself says `approved` with `verifiedAt`
 *   (the e-mail was verified) and `approvedAt`. The event is only a trigger; the row is re-read here, and
 *   the school name, e-mail, country and archetype come from the row, never
 *   from the event.
 * - SBT assigns the tenant id (it ignores one in the request), so a retry
 *   cannot be made idempotent by id. Instead the sign-up id travels in the
 *   tenant data, SBT stores it on the tenant record, and a delivery first looks
 *   for a tenant carrying this sign-up id and treats one as done. Rehearsed on
 *   Floci: without the lookup a re-delivered event registered a second tenant.
 * - Two deliveries at the same instant cannot both register: each first claims
 *   the SIGNUP row with a conditional write (`provisionClaim`), and the one
 *   that loses retries later, by when the winner's tenant is found. A claim is
 *   released when its delivery fails and expires after CLAIM_LEASE_MS if the
 *   function dies holding it.
 * - Tier is always BASIC. The tenant tag is `production`: a trial tenant keeps
 *   the default-deny deprovision guard (D7.4), and no shared-types change is
 *   needed. The one exception (#2396) is a sign-up whose verified e-mail is
 *   on the operator's test-address list (`TEST_SIGNUP_EMAILS`, empty by
 *   default): it is tagged `internal-dev-rehearsal`, so the final new-tenant
 *   test run can be offboarded through the normal path. A real school cannot
 *   reach that tag, because the address must be verified and only exact
 *   listed addresses (or their `+suffix` forms) match.
 * - A refusal emits `SignupProvisionRefused` for the sign-up consumer. Apart
 *   from the claim, this function never writes the platform table, and it
 *   never releases the school lock; the consumer decides.
 * - The Cognito invite sent later by the tenant provisioner is not a second
 *   verification.
 */
import { PermanentFailure, normalizeArchetype } from './sbt-lifecycle';

export const SIGNUP_SOURCE = 'edforge.signup';
export const SIGNUP_APPROVED_DETAIL_TYPE = 'SignupApproved';
export const SIGNUP_REFUSED_DETAIL_TYPE = 'SignupProvisionRefused';

export interface SignupRow {
  status?: string;
  verifiedAt?: string;
  approvedAt?: string;
  schoolName?: string;
  contactEmail?: string;
  country?: string;
  archetype?: string;
}

export interface CreateTenantBody {
  signupId: string;
  tenantName: string;
  tier: 'BASIC';
  email: string;
  country: string;
  archetype: string;
  tenantTag: 'production' | typeof TEST_SIGNUP_TAG;
  useFederation: 'false';
}

export type CreateTenantResult = { status: 'created' } | { status: 'exists' };

/**
 * Sign-up statuses (signup-billing-storage §3.4). `approved` is the one that
 * provisions: a PABSON school with an IEMIS lock reaches it when its e-mail is
 * verified, a GENERIC school when the owner approves.
 */
export const PROVISIONABLE_STATUS = 'approved';
/** The row may not have caught up yet, or the sign-up is still in flight: retry, never refuse. */
const NOT_YET_STATUSES = ['pending_verify', 'pending_approval'];

export interface SignupDeps {
  /** Must be a strongly consistent read: the event fires right after the approval transaction commits. */
  getSignup(signupId: string): Promise<SignupRow | undefined>;
  /** The id of a tenant whose record carries this sign-up id, if one exists. */
  findTenantForSignup(signupId: string): Promise<string | undefined>;
  /** Claims the SIGNUP row for this delivery (status was just read as approved); false when a live claim is held by another. */
  claimProvision(signupId: string, claim: string, nowMs: number, leaseMs: number): Promise<boolean>;
  /** Drops this delivery's claim; a claim held by another is left alone. */
  releaseProvision(signupId: string, claim: string): Promise<void>;
  newClaim(): string;
  createTenant(body: CreateTenantBody): Promise<CreateTenantResult>;
  emitRefusal(detail: { signupId: string; reason: string }): Promise<void>;
  alertOperator(subject: string, body: Record<string, unknown>): Promise<void>;
  /** The operator's test sign-up addresses (#2396); empty for every real deploy unless set. */
  testSignupEmails?: readonly string[];
}

export const CLAIM_LEASE_MS = 5 * 60_000;

export const TEST_SIGNUP_TAG = 'internal-dev-rehearsal';

/** Exact listed address, or its `local+anything@domain` form; anything malformed matches nothing. */
export function isTestSignupEmail(email: string, listed: readonly string[]): boolean {
  const at = email.lastIndexOf('@');
  if (at <= 0) return false;
  const base = `${email.slice(0, at).split('+')[0]}${email.slice(at)}`;
  return listed.some((l) => {
    const entry = l.trim().toLowerCase();
    return /^[^@\s+]+@[^@\s]+\.[^@\s]+$/.test(entry) && (entry === email || entry === base);
  });
}

export function buildCreateTenantBody(signupId: string, row: SignupRow, testEmails: readonly string[] = []): CreateTenantBody {
  const email = String(row.contactEmail ?? '').trim().toLowerCase();
  const tenantName = String(row.schoolName ?? '').trim();
  const country = String(row.country ?? '').trim().toUpperCase();
  if (!email) throw new PermanentFailure('sign-up has no contact email');
  if (!tenantName) throw new PermanentFailure('sign-up has no school name');
  if (!country) throw new PermanentFailure('sign-up has no country');
  return {
    signupId,
    tenantName,
    tier: 'BASIC',
    email,
    country,
    archetype: normalizeArchetype(row.archetype),
    tenantTag: isTestSignupEmail(email, testEmails) ? TEST_SIGNUP_TAG : 'production',
    useFederation: 'false',
  };
}

export async function provisionVerifiedSignup(deps: SignupDeps, detail: { signupId?: unknown }): Promise<'created' | 'exists' | 'refused'> {
  const signupId = String(detail.signupId ?? '').trim();
  if (!signupId) throw new Error('SignupApproved event without signupId');
  try {
    const row = await deps.getSignup(signupId);
    if (!row) throw new PermanentFailure('sign-up not found');
    if (row.status === 'provisioned') return 'exists';
    if (NOT_YET_STATUSES.includes(row.status ?? '')) {
      throw new Error(`sign-up is not approved yet (status '${row.status}'); retrying`);
    }
    if (row.status !== PROVISIONABLE_STATUS || !row.verifiedAt || !row.approvedAt) {
      throw new PermanentFailure(
        `sign-up cannot be provisioned (status '${row.status ?? ''}', verified ${row.verifiedAt ? 'yes' : 'no'}, approved ${row.approvedAt ? 'yes' : 'no'})`,
      );
    }
    if (await deps.findTenantForSignup(signupId)) return 'exists';
    const claim = deps.newClaim();
    if (!(await deps.claimProvision(signupId, claim, Date.now(), CLAIM_LEASE_MS))) {
      throw new Error('another delivery is provisioning this sign-up; retrying');
    }
    try {
      if (await deps.findTenantForSignup(signupId)) return 'exists';
      const result = await deps.createTenant(buildCreateTenantBody(signupId, row, deps.testSignupEmails ?? []));
      return result.status;
    } catch (err) {
      await deps.releaseProvision(signupId, claim).catch(() => undefined);
      throw err;
    }
  } catch (err) {
    if (!(err instanceof PermanentFailure)) throw err;
    await deps.emitRefusal({ signupId, reason: err.message });
    await deps.alertOperator(`[EdForge] Sign-up provisioning refused: ${signupId}`, { signupId, reason: err.message }).catch(() => undefined);
    return 'refused';
  }
}
