import { BadRequestException } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService, paysTargetKind } from './payments.service';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';

const ctx = { tenantId: 't', userId: 'u', role: 'TenantAdmin', jwtToken: 'j' } as any;
const SCHOOL = '22222222-2222-4222-8222-222222222222';

const row = (paymentId: string, over: Record<string, unknown>) => ({
  entityType: 'PAYMENT', paymentId, status: 'completed', gateway: 'cash', amount: 100, refunds: [],
  schoolId: SCHOOL, createdAt: '2026-12-01T00:00:00Z', paidAt: '2026-12-01T00:00:00Z',
  gsi1pk: 'p', gsi1sk: `PAYMENT#completed#2026-12-01#${paymentId}`, entityKey: `PAYMENT#${paymentId}`, tenantId: 't', ...over,
});

describe('paysTargetKind (#894)', () => {
  it('reads the legs; a row from before applications is its invoice', () => {
    expect(paysTargetKind({ invoiceId: 'i1' } as any, 'invoice')).toBe(true);
    expect(paysTargetKind({ invoiceId: 'i1' } as any, 'previous_balance')).toBe(false);
    expect(paysTargetKind({ invoiceId: null, applications: [{ targetType: 'opening_balance', amount: 5 }] } as any, 'previous_balance')).toBe(true);
    expect(paysTargetKind({ invoiceId: null, applications: [{ targetType: 'opening_balance', amount: 5 }] } as any, 'invoice')).toBe(false);
    const both = { invoiceId: null, applications: [{ targetType: 'invoice', invoiceId: 'i', amount: 1 }, { targetType: 'opening_balance', amount: 5 }] } as any;
    expect(paysTargetKind(both, 'invoice') && paysTargetKind(both, 'previous_balance')).toBe(true);
  });
});

describe('PaymentsService.listBySchool — targetKind (#894)', () => {
  const all = [
    row('p1', { invoiceId: 'i1', applications: [{ targetType: 'invoice', invoiceId: 'i1', amount: 100 }] }),
    row('p2', { invoiceId: null, applications: [{ targetType: 'opening_balance', amount: 100, studentId: 's1' }] }),
    row('p3', { invoiceId: null, applications: [{ targetType: 'invoice', invoiceId: 'i2', amount: 60 }, { targetType: 'opening_balance', amount: 40, studentId: 's2' }] }),
    row('p4', { invoiceId: 'i4' }),
  ];
  const build = () => {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([]),
      queryGSI: jest.fn(async (...args: unknown[]) => ({ items: all, hasMore: false, lastEvaluatedKey: undefined, _a: args })),
    };
    const svc = new PaymentsService(ddb as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    return svc;
  };
  const ids = async (targetKind?: 'invoice' | 'previous_balance') =>
    (await build().listBySchool('s', ctx, { targetKind })).items.map((p) => p.id);

  it('filters to the legs asked for, and none lists all', async () => {
    expect(await ids('previous_balance')).toEqual(['p2', 'p3']);
    expect(await ids('invoice')).toEqual(['p1', 'p3', 'p4']);
    expect(await ids()).toEqual(['p1', 'p2', 'p3', 'p4']);
  });
});

describe('PaymentsController.listSchoolPayments — targetKind (#894)', () => {
  const build = () => {
    const paymentsService = { listBySchool: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
    const controller = new PaymentsController(
      paymentsService as any, {} as any, {} as any, {} as any, new JobsDispatcherService({}), {} as any, {} as any, {} as any,
      {} as any,
    );
    const list = (targetKind?: string) => controller.listSchoolPayments(
      SCHOOL, '', '', '', '', '', { userId: 'u', tenantId: 't', email: '', globalRole: 'TenantAdmin' },
      { headers: { authorization: 'Bearer j' } } as any, undefined, undefined, undefined, targetKind,
    );
    return { paymentsService, list };
  };

  it('passes a valid kind to the service', async () => {
    const { paymentsService, list } = build();
    await list('previous_balance');
    expect(paymentsService.listBySchool.mock.calls[0][2]).toMatchObject({ targetKind: 'previous_balance' });
  });

  it('refuses another value with INVALID_TARGET_KIND', async () => {
    const { list } = build();
    const err = await list('both').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse().code).toBe('INVALID_TARGET_KIND');
  });
});
