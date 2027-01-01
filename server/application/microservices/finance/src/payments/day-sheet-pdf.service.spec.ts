import { DaySheetPdfService } from './day-sheet-pdf.service';
import { PaymentsService } from './payments.service';
import { reactPdf } from '@app/common-utils/lazy-pdf';

const context = { tenantId: 't1', userId: 'u1', jwtToken: 'j', schoolId: 's1' } as any;
const row = (over: Record<string, unknown>) => ({
  paymentId: 'p1', receiptNumber: 'RCP-1', gateway: 'cash', status: 'completed', amount: 100,
  currency: 'NPR', paidAt: '2026-11-22T04:00:00.000Z', createdAt: '2026-11-22T04:00:00.000Z', ...over,
});

describe('PaymentsService.listForDaySheet', () => {
  it("keeps the school day's taken money, voided since included, once each and oldest first", async () => {
    const byStatus: Record<string, unknown[]> = {
      completed: [
        row({ paymentId: 'late', paidAt: '2026-11-22T10:00:00.000Z' }),
        // 23:30 on the 21st in UTC is the 22nd in Kathmandu.
        row({ paymentId: 'early', paidAt: '2026-11-21T23:30:00.000Z' }),
        row({ paymentId: 'nextDay', paidAt: '2026-11-22T19:00:00.000Z' }),
      ],
      refunded: [row({ paymentId: 'late', paidAt: '2026-11-22T10:00:00.000Z' })],
      cancelled: [
        row({ paymentId: 'voided', status: 'cancelled' }),
        row({ paymentId: 'abandoned', status: 'cancelled', receiptNumber: undefined, paidAt: undefined }),
      ],
    };
    const queryGSI = jest.fn(async (...args: any[]) => ({ items: byStatus[args[11].lower.split('#')[1]] ?? [] }));
    const self = {
      dynamoDBClient: { getClient: async () => ({}), queryGSI },
      resolveTargets: async (_s: string, rows: unknown[]) => rows.map(() => undefined),
      toDtosWithTargets: (rows: any[]) => rows,
      withCreatedByNames: async (rows: unknown[]) => rows,
    };

    const rows = await PaymentsService.prototype.listForDaySheet.call(self, 's1', '2026-11-22', 'Asia/Kathmandu', context);

    expect(rows.map((r: any) => r.paymentId)).toEqual(['early', 'voided', 'late']);
    expect(queryGSI.mock.calls.map((c) => c[11].upper)).toContain('PAYMENT#cancelled#~');
  });
});

describe('a payment entered by day only', () => {
  it('is on that day west of UTC', async () => {
    const queryGSI = jest.fn(async (...args: any[]) => ({ items: args[11].lower.split('#')[1] === 'completed' ? [row({ paidAt: '2026-11-22' })] : [] }));
    const self = {
      dynamoDBClient: { getClient: async () => ({}), queryGSI },
      resolveTargets: async (_s: string, rows: unknown[]) => rows.map(() => undefined),
      toDtosWithTargets: (rows: any[]) => rows,
      withCreatedByNames: async (rows: unknown[]) => rows,
    };
    const rows = await PaymentsService.prototype.listForDaySheet.call(self, 's1', '2026-11-22', 'America/Chicago', context);
    expect(rows).toHaveLength(1);
  });
});

describe('DaySheetPdfService', () => {
  it('renders a PDF, net of refunds', async () => {
    const payments = {
      listForDaySheet: jest.fn(async () => [
        { ...row({ status: 'partially_refunded' }), id: 'p1', studentName: 'Sita Tamang', refunds: [{ status: 'completed', amount: 40 }] },
      ]),
    };
    const paper = {
      load: async () => ({
        branding: { schoolName: 'Test Valley School' },
        template: (await import('@aibrains/pdf-renderer')).receiptDescriptor.defaults('GENERIC', 'en-US'),
        settings: () => ({ defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'gregorian' }),
      }),
    };
    const identity = { getTenantTimezone: async () => 'Asia/Kathmandu' };
    const service = new DaySheetPdfService(payments as any, identity as any, paper as any);

    const buffer = await service.render('s1', '2026-11-22', context);

    expect(buffer.subarray(0, 4).toString()).toBe('%PDF');
    expect(payments.listForDaySheet).toHaveBeenCalledWith('s1', '2026-11-22', 'Asia/Kathmandu', context);
  }, 30_000);

  it('shows no time for a payment entered by day only', async () => {
    const draw = jest.spyOn(reactPdf(), 'renderToBuffer').mockResolvedValue(Buffer.from('%PDF'));
    const payments = { listForDaySheet: async () => [{ ...row({ paidAt: '2026-11-22' }), id: 'p1' }] };
    const paper = { load: async () => ({ branding: {}, template: {}, settings: () => ({}) }) };
    const identity = { getTenantTimezone: async () => 'America/Chicago' };

    await new DaySheetPdfService(payments as any, identity as any, paper as any).render('s1', '2026-11-22', context);

    expect((draw.mock.calls[0][0] as any).props.data.payments[0].time).toBe('');
    draw.mockRestore();
  });

  it('subtracts only refunds completed on the Day Sheet school day (ignores later-day refunds)', async () => {
    const draw = jest.spyOn(reactPdf(), 'renderToBuffer').mockResolvedValue(Buffer.from('%PDF'));
    const payments = {
      listForDaySheet: async () => [{
        ...row({ status: 'partially_refunded', amount: 1000 }),
        id: 'p1',
        refunds: [
          { status: 'completed', amount: 150, refundedAt: '2026-11-22T06:00:00.000Z' },
          // 19:00 UTC is 00:45 on 2026-11-23 in Asia/Kathmandu -> next school day, must NOT reduce Nov 22.
          { status: 'completed', amount: 250, refundedAt: '2026-11-22T19:00:00.000Z' },
          { status: 'completed', amount: 100, refundedAt: '2026-11-25T06:00:00.000Z' },
        ],
      }],
    };
    const paper = { load: async () => ({ branding: {}, template: {}, settings: () => ({}) }) };
    const identity = { getTenantTimezone: async () => 'Asia/Kathmandu' };

    await new DaySheetPdfService(payments as any, identity as any, paper as any).render('s1', '2026-11-22', context);

    expect((draw.mock.calls[0][0] as any).props.data.payments[0]).toMatchObject({ amount: 850, refunded: 150 });
    draw.mockRestore();
  });
});
