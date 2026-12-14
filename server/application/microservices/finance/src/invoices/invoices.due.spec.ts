import { BadRequestException } from '@nestjs/common';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

const SCHOOL = '44444444-4444-4444-8444-444444444444';
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const tenant = { userId: 'u', tenantId: 't', email: '', globalRole: 'TenantAdmin' } as any;
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

const inv = (dueDate: string, amountDue: number, studentId: string) => ({ dueDate, amountDue, studentId });

describe('InvoicesService.dueByDate (#1506)', () => {
  it('groups open amount, invoices and distinct children by due date, ascending', async () => {
    const service = new InvoicesService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const read = jest.fn().mockResolvedValue({
      items: [inv('2026-12-20', 100.1, 's1'), inv('2026-12-18', 50, 's2'), inv('2026-12-20', 200.2, 's1'), inv('2026-12-20', 10, 's3'), inv('2026-12-19', 0, 's4')],
      truncated: false,
    });
    (service as any).readStaffList = read;
    (service as any).schoolToday = jest.fn().mockResolvedValue('2026-12-14');

    const out = await service.dueByDate('sch', ctx, { from: '2026-12-14', to: '2027-01-17' });

    expect(read).toHaveBeenCalledWith('sch', ctx, {
      status: ['issued', 'partially_paid', 'overdue'], dueFrom: '2026-12-14', dueTo: '2027-01-17',
    });
    expect(out.items).toEqual([
      { dueDate: '2026-12-18', openAmount: 50, invoiceCount: 1, studentCount: 1 },
      { dueDate: '2026-12-20', openAmount: 310.3, invoiceCount: 3, studentCount: 2 },
    ]);
    expect(out.totalOpen).toBe(360.3);
    expect(out).toMatchObject({ asOf: '2026-12-14', truncated: false, from: '2026-12-14', to: '2027-01-17' });
  });
});

describe('InvoicesController.totals?by=dueDate (#1506)', () => {
  const build = () => {
    const invoicesService: any = { dueByDate: jest.fn().mockResolvedValue({ items: [] }) };
    const controller = new InvoicesController(invoicesService, {} as any, {} as any, {} as any, {} as any, new JobsDispatcherService({}));
    const callDue = (from?: string, to?: string) =>
      controller.totals(SCHOOL, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, tenant, req, 'dueDate', from, to);
    return { controller, invoicesService, callDue };
  };
  const code = async (p: Promise<unknown>) => {
    try { await p; } catch (e) { expect(e).toBeInstanceOf(BadRequestException); return ((e as BadRequestException).getResponse() as any).code; }
    throw new Error('expected 400');
  };

  it('passes a valid range through', async () => {
    const { callDue, invoicesService } = build();
    await callDue('2026-12-14', '2027-01-17');
    expect(invoicesService.dueByDate).toHaveBeenCalledWith(SCHOOL, expect.anything(), { from: '2026-12-14', to: '2027-01-17' });
  });

  it('an unknown by is a 400', async () => {
    const { controller } = build();
    const call = controller.totals(SCHOOL, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, tenant, req, 'weekly');
    expect(await code(call)).toBe('INVALID_DATE_RANGE');
  });

  it('refuses a missing bound, an inverted range, a bad date and a range over a year', async () => {
    const { callDue } = build();
    expect(await code(callDue('2026-12-14', undefined))).toBe('INVALID_DATE_RANGE');
    expect(await code(callDue('2026-12-20', '2026-12-14'))).toBe('INVALID_DATE_RANGE');
    expect(await code(callDue('nope', '2026-12-14'))).toBe('INVALID_DATE');
    expect(await code(callDue('2026-01-01', '2027-06-01'))).toBe('INVALID_DATE_RANGE');
  });
});
