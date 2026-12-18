import { InvoicesService } from './invoices.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;
const fee = {
  feeStructureId: 'fs-1', name: 'Bus', academicYear: '2083-84', frequency: 'monthly', amount: 1000,
  priceSchedule: [{ feeStructureId: 'fs-2', effectiveFrom: '2026-08-01', amount: 3000, taxRate: 0, taxType: 'none' }],
} as any;

function service(years: unknown) {
  const svc = Object.create(InvoicesService.prototype) as any;
  svc.identityClient = { getAcademicYears: jest.fn().mockResolvedValue(years) };
  svc.schoolToday = jest.fn().mockResolvedValue('2026-12-17');
  return svc as { pricesInForce: (s: string, f: any[], d: any, c: any) => Promise<any[]> };
}

describe('pricesInForce — which refusal a support person sees (#2067 follow-up)', () => {
  it('names the academic year when the bill\'s year is not one of the school\'s dated years', async () => {
    await expect(service([{ yearId: 'ay-9', name: '2090-91', startDate: '2033-04-14', endDate: '2034-04-13' }])
      .pricesInForce('s', [fee], { billingPeriod: '2083-05', academicYear: '2083-84' }, ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_YEAR_UNKNOWN', params: { feeStructureIds: ['fs-1'] } } });
  });

  it('keeps blaming the period when the year is found and the label is no month or term', async () => {
    await expect(service([{ yearId: 'ay-1', name: '2083-84', startDate: '2026-04-14', endDate: '2027-04-13' }])
      .pricesInForce('s', [fee], { billingPeriod: 'Bus round', academicYear: '2083-84' }, ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_PERIOD_UNKNOWN' } });
  });
});
