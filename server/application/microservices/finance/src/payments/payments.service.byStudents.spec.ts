import { BadRequestException } from '@nestjs/common';
import { PaymentsService, decodePaymentPosition, encodePaymentPosition } from './payments.service';
import type { PaymentEntity } from '../common/entities/payment.entity';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ctx = { tenantId: TENANT, userId: 'user-1', role: 'TenantAdmin', jwtToken: 'jwt' } as any;

function payment(id: string, studentId: string, paidAt: string, overrides: Partial<PaymentEntity> = {}): PaymentEntity {
  return {
    tenantId: TENANT,
    entityKey: `PAYMENT#${SCHOOL}#${id}`,
    entityType: 'PAYMENT',
    paymentId: id,
    invoiceId: `inv-${studentId}`,
    studentAccountId: `acc-${studentId}`,
    studentId,
    schoolId: SCHOOL,
    amount: 500,
    currency: 'NPR',
    gateway: 'cash',
    status: 'completed',
    paidAt,
    receiptNumber: `RCP-${id}`,
    gradeLevel: '4',
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`,
    gsi1sk: `PAYMENT#completed#${paidAt}`,
    createdAt: paidAt,
    updatedAt: paidAt,
    ...overrides,
  } as PaymentEntity;
}

const SIBLING_PAYMENT = payment('pay-family', 'stu-a', '2026-05-03T10:00:00Z', {
  invoiceId: null as any,
  familyId: 'family-1',
  applicationInvoiceIds: ['inv-stu-a', 'inv-stu-b'],
  applications: [
    { targetType: 'invoice', invoiceId: 'inv-stu-a', amount: 250 },
    { targetType: 'invoice', invoiceId: 'inv-stu-b', amount: 250 },
  ],
} as unknown as Partial<PaymentEntity>);

const BY_STUDENT: Record<string, PaymentEntity[]> = {
  'stu-a': [
    payment('pay-a2', 'stu-a', '2026-05-04T09:00:00Z'),
    SIBLING_PAYMENT,
    payment('pay-a1', 'stu-a', '2026-04-20T09:00:00Z', { status: 'refunded' }),
  ],
  'stu-b': [
    SIBLING_PAYMENT,
    payment('pay-b2', 'stu-b', '2026-05-03T10:00:00Z', { gradeLevel: '6' }),
    payment('pay-b1', 'stu-b', '2026-04-01T09:00:00Z', { gateway: 'bank_transfer' }),
  ],
};
const INVOICES = ['stu-a', 'stu-b'].map((s) => ({
  entityType: 'INVOICE', invoiceId: `inv-${s}`, invoiceNumber: `INV-${s}`, studentId: s, studentName: `Student ${s}`, schoolId: SCHOOL,
}));

function build() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: unknown, index: string, pk: string, sk: string) => {
      if (index === 'GSI2' && sk === 'PAYMENT#') return { items: BY_STUDENT[pk.split('#STUDENT#')[1]] ?? [], hasMore: false };
      if (index === 'GSI1' && sk === 'PAYMENT') return { items: [...BY_STUDENT['stu-a'], ...BY_STUDENT['stu-b']], hasMore: false };
      return { items: [], hasMore: false };
    }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      INVOICES.filter((inv) => keys.some((k) => k.entityKey.endsWith(inv.invoiceId)))),
  };
  const svc = new PaymentsService(ddb as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { svc, ddb };
}

const ids = (page: { items: Array<{ id: string }> }) => page.items.map((p) => p.id);

describe('PaymentsService.listByStudents', () => {
  it('a family: every member\'s payments, a shared one once, newest first then by id', async () => {
    const { svc } = build();
    const page = await svc.listByStudents(SCHOOL, ['stu-a', 'stu-b'], ctx);
    expect(ids(page)).toEqual(['pay-a2', 'pay-b2', 'pay-family', 'pay-a1', 'pay-b1']);
    expect(page.hasMore).toBe(false);
    expect(page.lastEvaluatedKey).toBeUndefined();
  });

  it('items are mapped as the school list maps them, targets included', async () => {
    const { svc } = build();
    const byStudents = await svc.listByStudents(SCHOOL, ['stu-a', 'stu-b'], ctx);
    const listed = await svc.listBySchool(SCHOOL, ctx);
    for (const item of byStudents.items) expect(item).toEqual(listed.items.find((p) => p.id === item.id));
    expect(byStudents.items.find((p) => p.id === 'pay-family')!.targets).toHaveLength(2);
  });

  it('pages by (paidAt, paymentId) through an opaque cursor', async () => {
    const { svc } = build();
    const first = await svc.listByStudents(SCHOOL, ['stu-a', 'stu-b'], ctx, { limit: 2 });
    expect(ids(first)).toEqual(['pay-a2', 'pay-b2']);
    expect(first.hasMore).toBe(true);
    expect(decodePaymentPosition(first.lastEvaluatedKey)).toEqual({ paidAt: '2026-05-03T10:00:00Z', paymentId: 'pay-b2' });

    const second = await svc.listByStudents(SCHOOL, ['stu-a', 'stu-b'], ctx, { limit: 2, cursor: first.lastEvaluatedKey });
    const third = await svc.listByStudents(SCHOOL, ['stu-a', 'stu-b'], ctx, { limit: 2, cursor: second.lastEvaluatedKey });
    expect(ids(second)).toEqual(['pay-family', 'pay-a1']);
    expect(ids(third)).toEqual(['pay-b1']);
    expect(third.hasMore).toBe(false);
  });

  it('applies the status, gateway and grade filters', async () => {
    const { svc } = build();
    expect(ids(await svc.listByStudents(SCHOOL, ['stu-a', 'stu-b'], ctx, { status: 'refunded' }))).toEqual(['pay-a1']);
    expect(ids(await svc.listByStudents(SCHOOL, ['stu-a', 'stu-b'], ctx, { gateway: 'bank_transfer' }))).toEqual(['pay-b1']);
    expect(ids(await svc.listByStudents(SCHOOL, ['stu-b'], ctx, { gradeLevel: '6' }))).toEqual(['pay-b2']);
  });

  it('10 by default, 50 at most', async () => {
    const { svc, ddb } = build();
    const many = Array.from({ length: 60 }, (_, i) => payment(`pay-${String(i).padStart(2, '0')}`, 'stu-c', `2026-04-01T00:00:${String(i).padStart(2, '0')}Z`));
    ddb.queryGSI.mockImplementation(async (_c: unknown, index: string, _pk: string, sk: string) =>
      ({ items: index === 'GSI2' && sk === 'PAYMENT#' ? many : [], hasMore: false }));
    expect((await svc.listByStudents(SCHOOL, ['stu-c'], ctx)).items).toHaveLength(10);
    expect((await svc.listByStudents(SCHOOL, ['stu-c'], ctx, { limit: 500 })).items).toHaveLength(50);
  });

  it('a cursor that is not a payment position is a 400 INVALID_CURSOR', async () => {
    const { svc, ddb } = build();
    for (const cursor of ['not-base64-json', Buffer.from(JSON.stringify({ w: 1, k: 'x' })).toString('base64')]) {
      const err = await svc.listByStudents(SCHOOL, ['stu-a'], ctx, { cursor }).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse().code).toBe('INVALID_CURSOR');
    }
    expect(ddb.queryGSI).not.toHaveBeenCalled();
    expect(decodePaymentPosition(encodePaymentPosition({ paidAt: 'p', paymentId: 'i' }))).toEqual({ paidAt: 'p', paymentId: 'i' });
  });
});
