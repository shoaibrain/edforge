/** #1947 — the residential-fees webhook: internal key, verified tenant, and a strict body. */
import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { BadRequestException } from '@nestjs/common';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { FinanceInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { ResidentialFeesWebhookController, residentialFeesSchema } from './residential-fees-webhook.controller';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ID = 'cccccccc-0000-4000-8000-000000000001';

describe('ResidentialFeesWebhookController', () => {
  it('sits behind the internal key, the claim-tenant guard and the JWT', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ResidentialFeesWebhookController)).toEqual([InternalApiKeyGuard, FinanceInternalClaimTenantGuard, JwtAuthGuard]);
  });

  it('needs something to do and caps the batch', () => {
    expect(residentialFeesSchema.safeParse({ schoolId: SCHOOL }).success).toBe(false);
    const period = { residencyId: ID, studentId: ID, feeStructureId: ID, effectiveFrom: '2026-04-01' };
    expect(residentialFeesSchema.safeParse({ schoolId: SCHOOL, periods: [period] }).success).toBe(true);
    expect(residentialFeesSchema.safeParse({ schoolId: SCHOOL, periods: Array(11).fill(period) }).success).toBe(false);
    expect(residentialFeesSchema.safeParse({ schoolId: SCHOOL, periods: [{ ...period, effectiveFrom: '01-04-2026' }] }).success).toBe(false);
  });

  it('bills hostel fees unless the call says transport', () => {
    const period = { residencyId: ID, studentId: ID, feeStructureId: ID, effectiveFrom: '2026-04-01' };
    expect(residentialFeesSchema.parse({ schoolId: SCHOOL, periods: [period] }).feeType).toBe('hostel');
    expect(residentialFeesSchema.parse({ schoolId: SCHOOL, feeType: 'transport', periods: [period] }).feeType).toBe('transport');
    expect(residentialFeesSchema.safeParse({ schoolId: SCHOOL, feeType: 'dining', periods: [period] }).success).toBe(false);
  });

  it('takes the tenant from the verified token, never the body', async () => {
    const assignments = { applyStayPeriods: jest.fn().mockResolvedValue({ changed: 1, unchanged: 0 }) };
    const ctrl = new ResidentialFeesWebhookController(assignments as any);
    const req = { headers: { authorization: 'Bearer tok' } } as any;
    await ctrl.apply({ schoolId: SCHOOL, tenantId: 'other', checkFeeStructureIds: [ID] }, req, { tenantId: 't-1', userId: 'u-1' } as any);
    expect(assignments.applyStayPeriods).toHaveBeenCalledWith(SCHOOL, expect.objectContaining({ checkFeeStructureIds: [ID], periods: [] }), expect.objectContaining({ tenantId: 't-1', jwtToken: 'tok' }));
    await expect(ctrl.apply({ schoolId: 'x' }, req, { tenantId: 't-1' } as any)).rejects.toBeInstanceOf(BadRequestException);
  });
});
