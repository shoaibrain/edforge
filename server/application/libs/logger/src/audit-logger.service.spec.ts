import { flushPendingWork, pendingWorkCount } from '@app/common-utils';
import type { AnalyticsEventsService } from '@app/analytics-events';
import { AuditAction, AuditLoggerService } from './audit-logger.service';

describe('AuditLoggerService analytics emission tracking (#459)', () => {
  it('registers AuditLogged emission so flushPendingWork waits before returning', async () => {
    let resolveEmit!: () => void;
    const emitGate = new Promise<void>((resolve) => {
      resolveEmit = resolve;
    });

    const order: string[] = [];
    const analytics = {
      emitAuditLogged: jest.fn().mockImplementation(async () => {
        await emitGate;
        order.push('audit-emitted');
      }),
    } as unknown as AnalyticsEventsService;

    const svc = new AuditLoggerService('identity-service', analytics);

    svc.log(
      AuditAction.USER_CREATED,
      { tenantId: 'ten-1', userId: 'u-1', userRole: 'TenantAdmin' },
      { type: 'USER', id: 'u-2' },
    );

    expect(analytics.emitAuditLogged).toHaveBeenCalledTimes(1);
    expect(pendingWorkCount()).toBe(1);

    let flushed = false;
    const flush = flushPendingWork(1_000).then((res) => {
      flushed = true;
      order.push('flushed');
      return res;
    });

    await new Promise((r) => setImmediate(r));
    expect(flushed).toBe(false);

    resolveEmit();
    const res = await flush;
    expect(res).toEqual({ drained: 1, timedOut: 0 });
    expect(order).toEqual(['audit-emitted', 'flushed']);
  });
});
