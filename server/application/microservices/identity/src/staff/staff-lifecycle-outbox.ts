import type { OutboxHandler } from '@app/common-utils';
import type { RequestContext } from '../common/entities/base.entity';
import { STAFF_ACCOUNT_EFFECTS, type StaffAccountEffects, type StaffAccountEffectsPayload } from './staff-account-effects';
import { STAFF_STATUS_CHANGED, type StaffStatusChangedDetail, type StaffStatusEventPublisher } from './staff-status-event';

/**
 * The identity outbox kinds the staff lifecycle writes, with their
 * handlers: the same map serves inline delivery after the status write and
 * the scheduled sweep. `contextFor` gives the request context an item runs
 * with (the operator's inline, a job context in the sweep).
 */
export function staffLifecycleOutboxHandlers(deps: {
  effects: () => StaffAccountEffects;
  events: StaffStatusEventPublisher;
  run: <T>(tenantId: string, fn: () => Promise<T>) => Promise<T>;
  contextFor: (tenantId: string, actorUserId: string) => RequestContext;
}): Record<string, OutboxHandler> {
  return {
    [STAFF_ACCOUNT_EFFECTS]: (item) => {
      const payload = item.payload as StaffAccountEffectsPayload;
      return deps.run(item.tenantId, () => deps.effects().apply(item.tenantId, payload, deps.contextFor(item.tenantId, payload.actorUserId)));
    },
    [STAFF_STATUS_CHANGED]: (item) => deps.events.publish(item.payload as StaffStatusChangedDetail),
  };
}
