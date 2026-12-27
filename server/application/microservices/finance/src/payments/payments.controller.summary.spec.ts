/**
 * FIN-8.8 — `GET /finance/schools/:schoolId/payments/summary?from=&to=`.
 * Authenticated (401 without a token), finance staff with billing:view
 * (403 otherwise). The role matrix is in __tests__/school-reads.access.spec.ts.
 */
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { accessHarness, SCHOOL } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { PaymentsController } from './payments.controller';

function setup() {
  const h = accessHarness(new Map([[FinanceStaffGuard, (_r: any, identity: any) => new FinanceStaffGuard(identity)]]));
  const summary = { getSummary: jest.fn().mockResolvedValue({ netCollected: 7900 }) };
  const controller = new PaymentsController(
    {} as any,
    h.identityClient,
    {} as any,
    {} as any,
    new JobsDispatcherService({}),
    summary as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const call = (user: any, from?: string, to?: string) =>
    h.call(
      user,
      {
        controller: PaymentsController,
        handler: PaymentsController.prototype.getPaymentsSummary,
        params: { schoolId: SCHOOL },
        query: { from, to },
      },
      (t, req) => controller.getPaymentsSummary(SCHOOL, from, to, undefined, undefined, t, req),
    );
  return { h, call, summary };
}

describe('PaymentsController.getPaymentsSummary (FIN-8.8)', () => {
  const handler = PaymentsController.prototype.getPaymentsSummary;

  it('is GET schools/:schoolId/payments/summary behind JwtAuthGuard (401), PermissionGuard and FinanceStaffGuard', () => {
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('schools/:schoolId/payments/summary');
    expect(Reflect.getMetadata(GUARDS_METADATA, PaymentsController)).toContain(JwtAuthGuard);
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([PermissionGuard, FinanceStaffGuard]);
  });

  it('an Accountant reaches the service with the range as sent', async () => {
    const { h, call, summary } = setup();
    expect(await call(await h.user('u-acc', ['Accountant']), '2026-11-01', '2026-11-30')).toEqual({ allowed: true });
    expect(summary.getSummary).toHaveBeenCalledWith(
      SCHOOL,
      expect.objectContaining({ schoolId: SCHOOL }),
      { from: '2026-11-01', to: '2026-11-30' },
    );
  });

  it('passes no range when none is given', async () => {
    const { h, call, summary } = setup();
    await call(h.tenantAdmin());
    expect(summary.getSummary).toHaveBeenCalledWith(SCHOOL, expect.anything(), {});
  });

  it('a Parent, a Student and a Teacher are refused, and the service is not called', async () => {
    const { h, call, summary } = setup();
    for (const role of ['Parent', 'Student', 'Teacher'] as const) {
      expect(await call(await h.user(`u-${role}`, [role]))).toMatchObject({ allowed: false, status: 403 });
    }
    expect(summary.getSummary).not.toHaveBeenCalled();
  });
});
