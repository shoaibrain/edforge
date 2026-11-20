import type { INestApplicationContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import {
  ACADEMICS_EVENT_SOURCE,
  detailSignatureValid,
  GUARDIAN_UNLINKED_DETAIL_TYPE,
  JOB_CONTEXT_MAX_AGE_MS,
  recordCoreMetric,
  type GuardianUnlinkedDetail,
} from '@app/common-utils';
import { runAsJob } from '../common/job-scope';
import { RoleSyncService } from '../roles/role-sync.service';
import type { RequestContext } from '../common/entities/base.entity';

/** An EventBridge event as a Lambda target receives it. */
export interface EventBridgeEnvelope {
  source?: string;
  'detail-type'?: string;
  detail?: unknown;
}

export function isGuardianUnlinkedEvent(event: unknown): event is EventBridgeEnvelope {
  const e = event as EventBridgeEnvelope | null;
  return !!e && e.source === ACADEMICS_EVENT_SOURCE && e['detail-type'] === GUARDIAN_UNLINKED_DETAIL_TYPE;
}

export type UnlinkedRefusal = 'malformed' | 'no-key' | 'tampered' | 'expired';

/**
 * CORE-5.B14 — a `GuardianUnlinked` detail identity may act on: well formed,
 * signed with the shared job key (so only a service holding it wrote it) and
 * no older than a job context may be. Anything else is refused, not retried.
 */
export function verifyGuardianUnlinked(
  detail: unknown,
  key: string | undefined,
  now: Date = new Date(),
): { ok: true; detail: GuardianUnlinkedDetail } | { ok: false; reason: UnlinkedRefusal } {
  const d = detail as Partial<GuardianUnlinkedDetail> | null;
  if (!d || d.eventType !== GUARDIAN_UNLINKED_DETAIL_TYPE || typeof d.tenantId !== 'string' || !d.tenantId
    || typeof d.schoolId !== 'string' || !d.schoolId || typeof d.userId !== 'string' || !d.userId
    || typeof d.studentId !== 'string' || typeof d.timestamp !== 'string'
    || typeof d.remainingLinkedStudentsAtSchool !== 'number' || d.remainingLinkedStudentsAtSchool < 0) {
    return { ok: false, reason: 'malformed' };
  }
  if (!key) return { ok: false, reason: 'no-key' };
  if (!detailSignatureValid(d as Record<string, unknown>, key)) return { ok: false, reason: 'tampered' };
  const age = now.getTime() - Date.parse(d.timestamp);
  if (!Number.isFinite(age) || age < -60_000 || age > JOB_CONTEXT_MAX_AGE_MS) return { ok: false, reason: 'expired' };
  return { ok: true, detail: d as GuardianUnlinkedDetail };
}

export type UnlinkedOutcome = 'refused' | 'removed' | 'kept' | 'none';

/** The actor people-audit rows name for grants this consumer ends. */
export const GUARDIAN_UNLINKED_ACTOR = 'system:guardian-unlinked';

/**
 * The identity consumer of `GuardianUnlinked` (CORE-5.B14). After verifying
 * the event it ends the guardian grant for that child, and every guardian
 * grant at the school once no linked child remains there (CORE-5.B15), on a
 * session tagged with the event's tenant.
 */
export class GuardianUnlinkedConsumer {
  private readonly logger = new Logger(GuardianUnlinkedConsumer.name);

  constructor(
    private readonly getApp: () => Promise<INestApplicationContext>,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async handle(event: EventBridgeEnvelope): Promise<UnlinkedOutcome> {
    const verified = verifyGuardianUnlinked(event.detail, this.env.JOB_CONTEXT_KEY);
    if (verified.ok === false) {
      if (verified.reason === 'no-key') throw new Error('JOB_CONTEXT_KEY is not set');
      this.logger.warn({ action: 'guardian_unlinked.refused', reason: verified.reason });
      recordCoreMetric('IdentityEventRefused', { service: 'identity', event: GUARDIAN_UNLINKED_DETAIL_TYPE, reason: verified.reason });
      return 'refused';
    }
    const d = verified.detail;
    const context: RequestContext = { tenantId: d.tenantId, userId: GUARDIAN_UNLINKED_ACTOR, email: '', globalRole: 'TenantUser', jwtToken: '' };
    const roleSync = (await this.getApp()).get(RoleSyncService, { strict: false });
    const outcome = await runAsJob(d.tenantId, () =>
      roleSync.endGuardianGrant(d.userId, d.schoolId, d.studentId, d.remainingLinkedStudentsAtSchool, d.timestamp, context));
    this.logger.log({ action: 'guardian_unlinked.handled', outcome, schoolId: d.schoolId, remaining: d.remainingLinkedStudentsAtSchool });
    return outcome;
  }
}
