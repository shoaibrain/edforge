import type { JobContext, SignedJobContext } from './job-context';

/**
 * CORE-5.B08 — the contract between the academics worker and the identity
 * jobs function. Academics invokes the function with the signed job context
 * (5.B01); identity verifies it with the same key and re-checks the actor, so
 * the tenant is never taken from the payload on trust.
 */

/** The job-context scope guardian portal provisioning requires. */
export const GUARDIAN_PROVISION_SCOPE = 'guardian:provision';

/**
 * School roles that may still provision a guardian's portal account when the
 * job runs; TenantAdmin always may. Empty today: `POST /users/parent-accounts`
 * is TenantAdmin-only. POL-08 (5.B13) decides whether Principals join.
 */
export const GUARDIAN_PROVISION_ROLES: readonly string[] = [];

export interface ProvisionGuardianPortalInput {
  schoolId: string;
  studentId: string;
  guardianId: string;
  email: string;
  firstName: string;
  lastName: string;
  phone?: string;
}

export interface ProvisionGuardianPortalJob {
  version: 1;
  command: 'provisionGuardianPortal';
  job: SignedJobContext;
  input: ProvisionGuardianPortalInput;
}

export type IdentityJobResult =
  | { ok: true; userId: string; reused: boolean; inviteSent: boolean }
  /** `retryable` false: the caller records the failure; true: the caller retries later. */
  | { ok: false; code: string; status: number; retryable: boolean };

export type JobRowReader = (tenantId: string, entityKey: string) => Promise<Record<string, unknown> | null | undefined>;

/**
 * Whether the job's actor may still act now: an active TenantAdmin, or an
 * active, unexpired role at `schoolId` among `roles`.
 */
export async function jobActorAllowed(
  read: JobRowReader,
  ctx: Pick<JobContext, 'tenantId' | 'actorUserId'>,
  grant: { schoolId: string; roles: readonly string[] },
  now: Date = new Date(),
): Promise<boolean> {
  const user = await read(ctx.tenantId, `USER#${ctx.actorUserId}`);
  if (user?.globalRole === 'TenantAdmin' && (user.status === 'active' || user.status === undefined)) return true;
  const row = await read(ctx.tenantId, `USER#${ctx.actorUserId}#ROLE#${grant.schoolId}`);
  if (!row || row.isActive !== true) return false;
  if (typeof row.expiresAt === 'string' && new Date(row.expiresAt) <= now) return false;
  const held = Array.isArray(row.roles) && row.roles.includes(row.role) ? (row.roles as string[]) : [row.role as string];
  return held.some((r) => grant.roles.includes(r));
}
