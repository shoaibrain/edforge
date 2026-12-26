import { describe, expect, it, jest } from '@jest/globals';
import { PaymentsService } from './payments.service';
import type { RequestContext } from '../common/entities/base.entity';

const CTX: RequestContext = { userId: 'u', tenantId: 'tenant-a', email: 'e@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };
const DAY = '2026-12-14';

const row = (id: string, status: string, at: string, keyStatus = status) => ({
  paymentId: id, schoolId: 's', status, paidAt: at, createdAt: at, amount: 1, gsi1sk: `PAYMENT#${keyStatus}#${at}`,
});

describe('PaymentsService.listKeptOnDay', () => {
  it('reaches the day’s payments past any number of failed and pending rows', async () => {
    const stored = [
      ...Array.from({ length: 150 }, (_, i) => row(`f${i}`, 'failed', `2026-12-14T0${i % 9}:00:00Z`)),
      ...Array.from({ length: 150 }, (_, i) => row(`p${i}`, 'pending', `2026-12-14T0${i % 9}:00:00Z`)),
      row('early', 'completed', '2026-12-13T20:00:00Z'), // 14 Dec in Kathmandu
      row('late', 'partially_refunded', '2026-12-14T09:00:00Z', 'completed'),
      row('gone', 'refunded', '2026-12-14T08:00:00Z', 'completed'),
      row('yesterday', 'completed', '2026-12-13T10:00:00Z'),
    ];
    const ddb = {
      getClient: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
      // The fake honours the sort-key range, as the index does.
      queryGSI: jest.fn(async (...args: unknown[]) => {
        const { lower, upper } = args[11] as { lower: string; upper: string };
        return { items: stored.filter((r) => r.gsi1sk >= lower && r.gsi1sk <= upper), hasMore: false };
      }),
      batchGetItems: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    };
    const identity = { getUserDisplayName: jest.fn<() => Promise<string>>().mockResolvedValue('') };
    const service = new PaymentsService(ddb as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, identity as never, {} as never);
    const out = await service.listKeptOnDay('s', DAY, 'Asia/Kathmandu', CTX, 5);
    expect(out.map((p) => p.id)).toEqual(['late', 'early']);
  });
});
