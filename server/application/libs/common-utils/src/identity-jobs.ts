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
 * CORE-5.B13 (POL-08) — the school roles that may provision a guardian's
 * portal account when the job runs, besides TenantAdmin: a Principal of the
 * school.
 */
export const GUARDIAN_PROVISION_ROLES: readonly string[] = ['Principal'];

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

/** CORE-5.B14 — the event academics publishes when a guardian link row is deleted. */
export const GUARDIAN_UNLINKED_DETAIL_TYPE = 'GuardianUnlinked';
export const ACADEMICS_EVENT_SOURCE = 'edforge.academics-service';

export interface GuardianUnlinkedDetail extends Record<string, unknown> {
  eventType: typeof GUARDIAN_UNLINKED_DETAIL_TYPE;
  timestamp: string;
  tenantId: string;
  schoolId: string;
  userId: string;
  studentId: string;
  /** The user's link rows still at this school after the delete. */
  remainingLinkedStudentsAtSchool: number;
  signature: string;
}

/**
 * CORE-11.B01 (POL-05) — the event academics publishes when a portal user's
 * access to a student moves school (a transfer: `toSchoolId` set) or ends at
 * one (a withdrawal or graduation once its window closed: no `toSchoolId`).
 * `role` is `Parent` for a linked guardian, `Student` for the student's own login.
 */
export const PORTAL_ACCESS_CHANGED_DETAIL_TYPE = 'PortalAccessChanged';

export interface PortalAccessChangedDetail extends Record<string, unknown> {
  eventType: typeof PORTAL_ACCESS_CHANGED_DETAIL_TYPE;
  timestamp: string;
  tenantId: string;
  userId: string;
  studentId: string;
  role: 'Parent' | 'Student';
  fromSchoolId: string;
  toSchoolId?: string;
  /** A grant-only change (same school both sides): when the link it grants was made. */
  linkedAt?: string;
  /** For `Parent`: the user's link rows still at `fromSchoolId` after the change. */
  remainingLinkedStudentsAtFromSchool: number;
  signature: string;
}

/**
 * CORE-13.B08 (DATA-13) — identity → academics: a user's sign-in email
 * changed in Cognito; academics updates the guardian copies linked to the
 * user. Signed with the shared job key (`signDetail`).
 */
export const IDENTITY_EVENT_SOURCE = 'edforge.identity-service';
export const USER_EMAIL_CHANGED_DETAIL_TYPE = 'UserEmailChanged';

export interface UserEmailChangedDetail extends Record<string, unknown> {
  eventType: typeof USER_EMAIL_CHANGED_DETAIL_TYPE;
  timestamp: string;
  tenantId: string;
  userId: string;
  email: string;
  signature: string;
}

/**
 * Identity → academics: a staff leave request was approved or declined;
 * academics tells the person. Signed with the shared job key (`signDetail`).
 */
export const STAFF_LEAVE_DECIDED_DETAIL_TYPE = 'StaffLeaveDecided';

export interface StaffLeaveDecidedDetail extends Record<string, unknown> {
  eventType: typeof STAFF_LEAVE_DECIDED_DETAIL_TYPE;
  timestamp: string;
  tenantId: string;
  schoolId: string;
  staffId: string;
  leaveId: string;
  decision: 'approved' | 'declined';
  signature: string;
}
