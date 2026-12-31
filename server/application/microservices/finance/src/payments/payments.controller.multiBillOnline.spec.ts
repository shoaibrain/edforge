/**
 * #2366 — the several-bill online payment route: behind `finMultiBillPay`,
 * idempotent on Idempotency-Key, and a parent may include only bills of
 * their own children. Verify checks every student of a several-bill session.
 */
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PaymentsController } from './payments.controller';
import { IDEMPOTENT_METADATA } from '../common/interceptors/idempotent.interceptor';
import { FamilyPayerGuard } from './family-payer.guard';

const SCHOOL = '44444444-4444-4444-8444-444444444444';
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const parent = { userId: 'parent-1', tenantId: 'tenant-1', globalRole: 'Parent' };

const DTO = {
  gateway: 'khalti',
  amount: 5000,
  applications: [
    { invoiceId: 'inv-1', amount: 3000 },
    { invoiceId: 'inv-2', amount: 1500 },
    { invoiceId: 'inv-3', amount: 500 },
  ],
  returnUrl: 'https://app.example/ok',
  cancelUrl: 'https://app.example/no',
} as any;

function build(owned: string[]) {
  const studentOf: Record<string, string> = { 'inv-1': 'stu-a', 'inv-2': 'stu-b', 'inv-3': 'stu-a' };
  const paymentsService: any = {
    getInvoiceForOwnershipCheck: jest.fn(async (_s: string, id: string) => ({ studentId: studentOf[id], studentAccountId: 'x' })),
    initiateMultiPayment: jest.fn().mockResolvedValue({ paymentSessionId: 'sess-1' }),
    resolveSessionContext: jest.fn().mockResolvedValue({ schoolId: SCHOOL, studentId: 'stu-a', studentIds: ['stu-a', 'stu-b'] }),
    verifyPayment: jest.fn().mockResolvedValue({ status: 'completed' }),
  };
  const identityClient: any = {
    getLinkedStudentIds: jest.fn(async () => owned),
    enforceStudentOwnership: jest.fn(async (studentId: string) => {
      if (!owned.includes(studentId)) throw new ForbiddenException('Access denied to this resource');
    }),
  };
  const controller = new PaymentsController(paymentsService, identityClient, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { controller, paymentsService, identityClient };
}

describe('POST schools/:schoolId/payments/initiate-multi', () => {
  it('is behind the finance flag guard, then the family payer guard, and is idempotent', () => {
    const handler = PaymentsController.prototype.initiateMultiPayment;
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as any[];
    expect(guards).toHaveLength(2);
    expect(guards[1]).toBe(FamilyPayerGuard);
    expect(Reflect.getMetadata(IDEMPOTENT_METADATA, handler)).toBe(true);
  });

  it('starts the payment when every bill is for one of the caller\'s linked children', async () => {
    const { controller, paymentsService, identityClient } = build(['stu-a', 'stu-b']);
    await expect(controller.initiateMultiPayment(SCHOOL, DTO, parent, req)).resolves.toEqual({ paymentSessionId: 'sess-1' });
    expect(identityClient.getLinkedStudentIds).toHaveBeenCalledWith('parent-1', SCHOOL, expect.anything());
    expect(paymentsService.initiateMultiPayment).toHaveBeenCalledWith(SCHOOL, DTO, expect.anything());
  });

  it('refuses with 403 when one bill belongs to a student who is not the caller\'s child', async () => {
    const { controller, paymentsService } = build(['stu-a']);
    await expect(controller.initiateMultiPayment(SCHOOL, DTO, parent, req)).rejects.toThrow(ForbiddenException);
    expect(paymentsService.initiateMultiPayment).not.toHaveBeenCalled();
  });
});

describe('GET payments/verify/:sessionId', () => {
  it('lets the guardian of every student in the session through', async () => {
    const { controller, paymentsService, identityClient } = build(['stu-a', 'stu-b']);
    await controller.verifyPayment('sess-1', {}, parent, req);
    expect(identityClient.enforceStudentOwnership).not.toHaveBeenCalled();
    expect(paymentsService.verifyPayment).toHaveBeenCalled();
  });

  it('refuses when the caller owns only some of them', async () => {
    const { controller, paymentsService } = build(['stu-a']);
    await expect(controller.verifyPayment('sess-1', {}, parent, req)).rejects.toThrow(ForbiddenException);
    expect(paymentsService.verifyPayment).not.toHaveBeenCalled();
  });

  it('a single-bill session of someone else\'s child still goes through the ownership check', async () => {
    const { controller, paymentsService, identityClient } = build([]);
    identityClient.enforceStudentOwnership.mockResolvedValue(undefined);
    paymentsService.resolveSessionContext.mockResolvedValueOnce({ schoolId: SCHOOL, studentId: 'stu-a' });
    await controller.verifyPayment('sess-1', {}, parent, req);
    expect(identityClient.enforceStudentOwnership).toHaveBeenCalledTimes(1);
    expect(identityClient.enforceStudentOwnership).toHaveBeenCalledWith('stu-a', SCHOOL, expect.anything());
  });
});
