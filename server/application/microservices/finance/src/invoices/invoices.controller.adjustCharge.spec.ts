/**
 * FIN-5.6 — `POST /finance/schools/:schoolId/invoices/:id/adjustments`.
 * Authenticated (401 without a token), finance staff with billing:manage
 * (403 otherwise), 201 on success. The role matrix itself is in
 * __tests__/permission-write-routes.access.spec.ts.
 */
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { accessHarness, SCHOOL } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController } from './invoices.controller';

const dto = { amount: 1000, reason: 'Stationery kit price reduced', idempotencyKey: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01' };

function setup() {
  const h = accessHarness(new Map([[FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)]]));
  const invoicesService = { adjustCharge: jest.fn().mockResolvedValue({ id: 'inv-1', amountCredited: 1000 }) };
  const controller = new InvoicesController(
    invoicesService as any,
    h.identityClient,
    {} as any,
    {} as any,
    {} as any,
    new JobsDispatcherService({}),
  );
  const call = (user: any) =>
    h.call(
      user,
      { controller: InvoicesController, handler: InvoicesController.prototype.adjustCharge, params: { schoolId: SCHOOL, id: 'inv-1' } },
      (t, req) => controller.adjustCharge(SCHOOL, 'inv-1', dto as any, t, req),
    );
  return { h, call, invoicesService };
}

describe('InvoicesController.adjustCharge (FIN-5.6)', () => {
  const handler = InvoicesController.prototype.adjustCharge;

  it('is POST :id/adjustments with the default 201, behind the controller-level JwtAuthGuard (401)', () => {
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(':id/adjustments');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBeUndefined();
    expect(Reflect.getMetadata(GUARDS_METADATA, InvoicesController)).toContain(JwtAuthGuard);
  });

  it('an Accountant reaches the service with the body as sent', async () => {
    const { h, call, invoicesService } = setup();
    expect(await call(await h.user('u-acc', ['Accountant']))).toEqual({ allowed: true });
    expect(invoicesService.adjustCharge).toHaveBeenCalledWith(SCHOOL, 'inv-1', dto, expect.objectContaining({ schoolId: SCHOOL }));
  });

  it('a VicePrincipal (no billing:manage) and a Parent are refused, and the service is not called', async () => {
    const { h, call, invoicesService } = setup();
    expect(await call(await h.user('u-vp', ['VicePrincipal']))).toMatchObject({ allowed: false, status: 403 });
    expect(await call(await h.user('u-p', ['Parent']))).toMatchObject({ allowed: false, status: 403 });
    expect(invoicesService.adjustCharge).not.toHaveBeenCalled();
  });
});
