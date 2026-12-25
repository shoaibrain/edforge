import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { FeeStructuresService } from './fee-structures.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ctx = { tenantId: TENANT, userId: 'user-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

const fee = { feeStructureId: 'fee-1', name: 'Tuition', feeType: 'tuition', isActive: true, version: 1, academicYear: '2083' };
const invoices = Array.from({ length: 5 }, (_, i) => ({
  entityKey: `INVOICE#${SCHOOL}#inv-${i}`,
  status: 'issued',
  studentId: `stu-${i}`,
  grandTotal: 1000,
  amountPaid: 0,
  lineItems: [{ feeStructureId: 'fee-1', total: 1000 }],
}));

function build(opts: { agreements?: unknown[] | Error; years?: unknown } = {}) {
  const queryGSI = jest.fn(async (
    _c: unknown, _i: string, _pk: string, sk: string, _op: string, _f: unknown, _v: unknown, _n: unknown,
    limit: number, _fwd: boolean, start?: { at: number },
  ) => {
    if (sk === 'FEE_STRUCTURE') return { items: [fee], hasMore: false };
    if (sk.startsWith('AGREEMENT')) {
      if (opts.agreements instanceof Error) throw opts.agreements;
      return { items: opts.agreements ?? [], hasMore: false };
    }
    const at = start?.at ?? 0;
    const next = at + limit < invoices.length ? Buffer.from(JSON.stringify({ at: at + limit })).toString('base64') : undefined;
    return { items: invoices.slice(at, at + limit), lastEvaluatedKey: next, hasMore: !!next };
  });
  const identityClient = {
    getAcademicYears: jest.fn().mockResolvedValue(opts.years === undefined ? [{ yearId: 'year-2083', name: '2083' }] : opts.years),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
  };
  const service = new FeeStructuresService({ getClient: jest.fn().mockResolvedValue({}), queryGSI } as any, {} as any, identityClient as any);
  return { service, queryGSI, identityClient };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return (err as BadRequestException).getResponse() as { code?: string };
  }
  throw new Error('expected an error');
};

describe('FeeStructuresService.usage', () => {
  it('reads the year catalog, its invoices and the live agreements', async () => {
    const { service, queryGSI } = build({
      agreements: [
        { coveredFeeTypes: ['tuition'], effectiveFrom: '2000-01-01', effectiveTo: '2999-12-31' },
        { coveredFeeTypes: ['tuition'], effectiveFrom: '2000-01-01', effectiveTo: '2001-01-01' },
        { coveredFeeTypes: ['tuition'], effectiveFrom: '2000-01-01', effectiveTo: '2999-12-31', isActive: false },
      ],
    });

    const usage = await service.usage(SCHOOL, { academicYear: '2083' }, ctx);

    expect(usage).toEqual({
      schoolId: SCHOOL,
      academicYear: '2083',
      truncated: false,
      items: [expect.objectContaining({ familyId: 'fee-1', invoices: 5, students: 5, billed: 5000, agreements: 1 })],
    });
    const invoiceCall = queryGSI.mock.calls.find((c) => c[3] === 'INVOICE#')!;
    expect(invoiceCall.slice(1, 7)).toEqual([
      'GSI1', `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, 'INVOICE#', 'begins_with', 'academicYear = :academicYear', { ':academicYear': '2083' },
    ]);
  });

  it('resolves a year id to its label', async () => {
    const { service, identityClient } = build();
    const usage = await service.usage(SCHOOL, { academicYearId: 'year-2083' }, ctx);
    expect(identityClient.getAcademicYears).toHaveBeenCalledWith(SCHOOL, ctx);
    expect(usage.academicYear).toBe('2083');
  });

  it('400 without a year or for an unknown id; 503 when identity is down', async () => {
    expect(await code(build().service.usage(SCHOOL, {}, ctx))).toMatchObject({ code: 'ACADEMIC_YEAR_REQUIRED' });
    expect(await code(build().service.usage(SCHOOL, { academicYearId: 'nope' }, ctx))).toMatchObject({ code: 'ACADEMIC_YEAR_NOT_FOUND' });
    const down = build({ years: null }).service.usage(SCHOOL, { academicYearId: 'year-2083' }, ctx);
    await expect(down).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('stops at its invoice budget and says so', async () => {
    const { service } = build();
    service.usageLimits = { pageSize: 2, maxInvoices: 3, maxPages: 40, timeBudgetMs: 60_000 };
    const usage = await service.usage(SCHOOL, { academicYear: '2083' }, ctx);
    expect(usage.truncated).toBe(true);
    expect(usage.items[0].invoices).toBe(4);
  });

  it('leaves agreements out when they cannot be read', async () => {
    const usage = await build({ agreements: new Error('boom') }).service.usage(SCHOOL, { academicYear: '2083' }, ctx);
    expect(usage.items[0].agreements).toBeUndefined();
    expect(usage.items[0].invoices).toBe(5);
  });

  it('answers the same school and year from cache for a minute', async () => {
    const { service, queryGSI } = build();
    await service.usage(SCHOOL, { academicYear: '2083' }, ctx);
    const reads = queryGSI.mock.calls.length;
    await service.usage(SCHOOL, { academicYear: '2083' }, ctx);
    expect(queryGSI.mock.calls.length).toBe(reads);
    await service.usage(SCHOOL, { academicYear: '2082' }, ctx);
    expect(queryGSI.mock.calls.length).toBeGreaterThan(reads);
  });
});

describe('FeeStructuresService.getFeeFamilies', () => {
  it('reads the year by its id, so a fee retired before a rename stays in its replacement family', async () => {
    const row = { schoolId: SCHOOL, academicYearId: 'year-2083', name: 'Annual', feeType: 'tuition', frequency: 'annual', gradeLevels: [] };
    const rows = [
      { ...row, feeStructureId: 'old', academicYear: '2083', amount: 1000, isActive: false },
      { ...row, feeStructureId: 'new', academicYear: '2083-renamed', amount: 1200, isActive: true },
    ];
    const queryGSI = jest.fn(async (...args: unknown[]) => {
      const field = String(args[5]).split(' = ')[0] as 'academicYear' | 'academicYearId';
      const wanted = (args[6] as Record<string, string>)[':academicYear'];
      return { items: rows.filter((r) => r[field] === wanted), hasMore: false };
    });
    const service = new FeeStructuresService({ getClient: jest.fn().mockResolvedValue({}), queryGSI } as any, {} as any, {} as any);

    const families = await service.getFeeFamilies(SCHOOL, [rows[1]], ctx);

    expect([...families.get('new')!].sort()).toEqual(['new', 'old']);
  });
});
