import { ConflictException, Logger } from '@nestjs/common';
import { recordCoreMetric, type OutboxHandler } from '@app/common-utils';
import type { RequestContext } from '../common/entities/base.entity';
import { STAFF_LIFECYCLE_SCHEDULED, type StaffLifecycleScheduledPayload } from './staff-lifecycle-schedule';
import type { StaffLifecycleService } from './staff-lifecycle.service';
import { STAFF_ACCOUNT_EFFECTS, type StaffAccountEffects, type StaffAccountEffectsPayload } from './staff-account-effects';
import { STAFF_STATUS_CHANGED, type StaffStatusChangedDetail, type StaffStatusEventPublisher } from './staff-status-event';

/**
 * The identity outbox kinds the staff lifecycle writes, with their
 * handlers: the same map serves inline delivery after the status write and
 * the scheduled sweep. `contextFor` gives the request context an item runs
 * with (the operator's inline, a job context in the sweep).
 */
const PERMANENT_SCHEDULE_CONFLICTS = new Set([
  'INVALID_EMPLOYMENT_TRANSITION',
  'EMPLOYMENT_STATUS_UNCHANGED',
  'SELF_LIFECYCLE_FORBIDDEN',
]);

export function staffLifecycleOutboxHandlers(deps: {
  effects: () => StaffAccountEffects;
  lifecycle: () => StaffLifecycleService;
  events: StaffStatusEventPublisher;
  run: <T>(tenantId: string, fn: () => Promise<T>) => Promise<T>;
  contextFor: (tenantId: string, actorUserId: string) => RequestContext;
  clock?: () => Date;
}): Record<string, OutboxHandler> {
  const clock = deps.clock ?? (() => new Date());
  return {
    [STAFF_ACCOUNT_EFFECTS]: (item) => {
      const payload = item.payload as StaffAccountEffectsPayload;
      return deps.run(item.tenantId, () => deps.effects().apply(item.tenantId, payload, deps.contextFor(item.tenantId, payload.actorUserId)));
    },
    [STAFF_STATUS_CHANGED]: (item) => deps.events.publish(item.payload as StaffStatusChangedDetail),
    // CORE-6.B06 — a scheduled transition, on its date, against the status the
    // staff member has then. One that is no longer allowed is skipped, not retried;
    // an optimistic-concurrency conflict (`EMPLOYMENT_STATUS_CHANGED`) is rethrown for retry.
    [STAFF_LIFECYCLE_SCHEDULED]: (item) => {
      const payload = item.payload as StaffLifecycleScheduledPayload;
      return deps.run(item.tenantId, async () => {
        try {
          await deps.lifecycle().execute(payload.staffId, payload.request, deps.contextFor(item.tenantId, payload.actorUserId), clock(), { scheduledRun: true });
        } catch (err: unknown) {
          if (!(err instanceof ConflictException)) throw err;
          const code = (err.getResponse() as { code?: string }).code ?? 'CONFLICT';
          if (!PERMANENT_SCHEDULE_CONFLICTS.has(code)) throw err;
          new Logger('StaffLifecycleSchedule').warn({ action: 'staff_lifecycle.scheduled_skipped', staffId: payload.staffId, code });
          recordCoreMetric('StaffScheduledTransitionSkipped', { service: 'identity', code });
        }
      });
    },
  };
}
