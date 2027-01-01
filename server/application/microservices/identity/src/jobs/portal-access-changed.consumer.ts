import type { INestApplicationContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import {
  ACADEMICS_EVENT_SOURCE,
  detailSignatureValid,
  JOB_CONTEXT_MAX_AGE_MS,
  PORTAL_ACCESS_CHANGED_DETAIL_TYPE,
  recordCoreMetric,
  type PortalAccessChangedDetail,
} from '@app/common-utils';
import { runAsJob } from '../common/job-scope';
import { RoleSyncService } from '../roles/role-sync.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { EventBridgeEnvelope } from './guardian-unlinked.consumer';

export function isPortalAccessChangedEvent(event: unknown): event is EventBridgeEnvelope {
  const e = event as EventBridgeEnvelope | null;
  return !!e && e.source === ACADEMICS_EVENT_SOURCE && e['detail-type'] === PORTAL_ACCESS_CHANGED_DETAIL_TYPE;
}

export type AccessChangeRefusal = 'malformed' | 'no-key' | 'tampered' | 'expired';

/**
 * CORE-11.B01 — a `PortalAccessChanged` detail identity may act on: well
 * formed, signed with the shared job key, and fresh. Anything else is
 * refused, not retried.
 */
export function verifyPortalAccessChanged(
  detail: unknown,
  key: string | undefined,
  now: Date = new Date(),
): { ok: true; detail: PortalAccessChangedDetail } | { ok: false; reason: AccessChangeRefusal } {
  const d = detail as Partial<PortalAccessChangedDetail> | null;
  if (!d || d.eventType !== PORTAL_ACCESS_CHANGED_DETAIL_TYPE || typeof d.tenantId !== 'string' || !d.tenantId
    || typeof d.userId !== 'string' || !d.userId || typeof d.studentId !== 'string' || !d.studentId
    || (d.role !== 'Parent' && d.role !== 'Student') || typeof d.fromSchoolId !== 'string' || !d.fromSchoolId
    || (d.toSchoolId !== undefined && (typeof d.toSchoolId !== 'string' || !d.toSchoolId))
    || (d.linkedAt !== undefined && !Number.isFinite(Date.parse(String(d.linkedAt))))
    || typeof d.timestamp !== 'string'
    || typeof d.remainingLinkedStudentsAtFromSchool !== 'number' || d.remainingLinkedStudentsAtFromSchool < 0) {
    return { ok: false, reason: 'malformed' };
  }
  if (!key) return { ok: false, reason: 'no-key' };
  if (!detailSignatureValid(d as Record<string, unknown>, key)) return { ok: false, reason: 'tampered' };
  const age = now.getTime() - Date.parse(d.timestamp);
  if (!Number.isFinite(age) || age < -60_000 || age > JOB_CONTEXT_MAX_AGE_MS) return { ok: false, reason: 'expired' };
  return { ok: true, detail: d as PortalAccessChangedDetail };
}

export type AccessChangeOutcome = 'refused' | { granted: boolean; ended: 'removed' | 'kept' | 'none' };

/** The actor people-audit rows name for grants this consumer changes. */
export const PORTAL_ACCESS_ACTOR = 'system:portal-access';

/**
 * The identity consumer of `PortalAccessChanged` (CORE-11.B01). On a
 * transfer (`toSchoolId`) it grants the user's Parent or Student role for the
 * student at the new school first, then ends the grant at the old one; at the
 * end of a POL-05 window it only ends it. With `toSchoolId` equal to
 * `fromSchoolId` (a guardian linked to a child at the school) it only grants.
 * On a session tagged with the event's tenant.
 */
export class PortalAccessChangedConsumer {
  private readonly logger = new Logger(PortalAccessChangedConsumer.name);

  constructor(
    private readonly getApp: () => Promise<INestApplicationContext>,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async handle(event: EventBridgeEnvelope): Promise<AccessChangeOutcome> {
    const verified = verifyPortalAccessChanged(event.detail, this.env.JOB_CONTEXT_KEY);
    if (verified.ok === false) {
      if (verified.reason === 'no-key') throw new Error('JOB_CONTEXT_KEY is not set');
      this.logger.warn({ action: 'portal_access_changed.refused', reason: verified.reason });
      recordCoreMetric('IdentityEventRefused', { service: 'identity', event: PORTAL_ACCESS_CHANGED_DETAIL_TYPE, reason: verified.reason });
      return 'refused';
    }
    const d = verified.detail;
    const context: RequestContext = { tenantId: d.tenantId, userId: PORTAL_ACCESS_ACTOR, email: '', globalRole: 'TenantUser', jwtToken: '' };
    const roleSync = (await this.getApp()).get(RoleSyncService, { strict: false });
    const outcome = await runAsJob(d.tenantId, async () => {
      let granted = false;
      const eventAt = d.linkedAt ?? d.timestamp;
      if (d.toSchoolId) {
        // Any Parent grant (same-school link or cross-school transfer) drops/revokes if a newer unlink is recorded.
        if (d.role === 'Parent' && await roleSync.guardianEndedSince(d.userId, d.toSchoolId, d.studentId, eventAt, context)) {
          this.logger.log({ action: 'portal_access_changed.stale_grant_dropped' });
          if (d.toSchoolId === d.fromSchoolId) return { granted: false, ended: 'none' as const };
        } else {
          await roleSync.assignSchoolRole(d.userId, d.toSchoolId, d.role, context, d.studentId);
          granted = true;
          // Re-check after writing the grant: an unlink recorded in between revokes this child's grant.
          if (d.role === 'Parent' && await roleSync.guardianEndedSince(d.userId, d.toSchoolId, d.studentId, eventAt, context)) {
            const ended = await roleSync.revokeGuardianGrant(d.userId, d.toSchoolId, d.studentId, context);
            granted = false;
            this.logger.log({ action: 'portal_access_changed.stale_grant_revoked', ended });
            if (d.toSchoolId === d.fromSchoolId) return { granted: false, ended };
          }
          if (d.toSchoolId === d.fromSchoolId) return { granted: true, ended: 'none' as const };
        }
      }
      const ended = d.role === 'Parent'
        ? await roleSync.endGuardianGrant(d.userId, d.fromSchoolId, d.studentId, d.remainingLinkedStudentsAtFromSchool, eventAt, context)
        : await roleSync.endStudentGrant(d.userId, d.fromSchoolId, d.studentId, eventAt, context);
      return { granted, ended };
    });
    this.logger.log({ action: 'portal_access_changed.handled', role: d.role, moved: !!d.toSchoolId, ended: outcome.ended });
    return outcome;
  }
}
