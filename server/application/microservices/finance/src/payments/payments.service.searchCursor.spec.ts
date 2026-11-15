import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';

const ctx = { tenantId: 't', userId: 'u', role: 'TenantAdmin', jwtToken: 'j' } as any;
const walk = (k: string) => Buffer.from(JSON.stringify({ w: 1, k, id: 'inv-1', x: 1 })).toString('base64');

describe('PaymentsService.listBySchool — invoice-number search cursors', () => {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const svc = new PaymentsService(ddb as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);

  beforeEach(() => ddb.queryGSI.mockClear());

  it.each([
    ['sorts above the range (an inverted BETWEEN)', 'INV-2083￿￿'],
    ['sorts below it', 'INV-1000'],
    ['is another prefix', 'RCP-2083-0001'],
  ])('a cursor whose invoice number %s is a 400, and nothing is read', async (_n, k) => {
    await expect(svc.listBySchool('s', ctx, { search: 'INV-2083', cursor: walk(k) })).rejects.toBeInstanceOf(BadRequestException);
    expect(ddb.queryGSI).not.toHaveBeenCalled();
  });

  it('a cursor inside the range reads from it', async () => {
    const page = await svc.listBySchool('s', ctx, { search: 'INV-2083', cursor: walk('INV-2083-0101') });
    expect(page).toEqual({ items: [], hasMore: false });
    expect(ddb.queryGSI.mock.calls[0][11]).toEqual({ lower: 'INVNUM#INV-2083-0101', upper: 'INVNUM#INV-2083￿' });
  });
});
