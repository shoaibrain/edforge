import { flag, newOutboxItem, type OutboxItem, type SignedJobContext } from '@app/common-utils';
import type { Guardian } from '../common/entities/student.entity';

/**
 * CORE-5.B07 (GP-02, GP-03) — guardian portal provisioning as an outbox
 * item. With `portalProvisioningMode` = `queue`, a guardian the operator asked
 * portal access for is provisioned by the worker (5.B08) from this item, on
 * the signed job context, instead of inline on the operator's token after
 * the response. The item names the student and guardian only; the worker
 * reads the guardian's name and email from the student row when it runs.
 */
export const PROVISION_GUARDIAN_PORTAL = 'PROVISION_GUARDIAN_PORTAL';

/** The job-context scope the provisioning worker requires. */
export const GUARDIAN_PROVISION_SCOPE = 'guardian:provision';

export type PortalProvisioningMode = 'inline' | 'queue';

export interface ProvisionGuardianPortalPayload extends Record<string, unknown> {
  studentId: string;
  guardianId: string;
  schoolId: string;
  job: SignedJobContext;
}

export async function portalProvisioningMode(): Promise<PortalProvisioningMode> {
  return (await flag('academics', 'portalProvisioningMode', 'inline')) === 'queue' ? 'queue' : 'inline';
}

/** Guardians the operator asked portal access for, that have an email and no account yet. */
export function guardiansToProvision(guardians: Guardian[]): Guardian[] {
  return guardians.filter((g) => g.portalIntent === true && !!g.email && !g.userId);
}

export function provisionItems(
  tenantId: string,
  studentId: string,
  schoolId: string,
  guardians: Guardian[],
  job: SignedJobContext,
  now: Date = new Date(),
): OutboxItem<ProvisionGuardianPortalPayload>[] {
  return guardiansToProvision(guardians).map((g) =>
    newOutboxItem<ProvisionGuardianPortalPayload>(tenantId, PROVISION_GUARDIAN_PORTAL, { studentId, guardianId: g.guardianId, schoolId, job }, now),
  );
}
