import { AgreementsService } from './agreements.service';

const ctx = { tenantId: 't', userId: 'u', role: 'TenantAdmin', jwtToken: 'j' } as any;
const entity = (id: string, o: Record<string, unknown> = {}) => ({
  agreementId: id, schoolId: 's', title: id, status: 'active', isActive: true, studentIds: [`${id}-s`], agreementType: 'fixed_total',
  effectiveFrom: '2026-10-01', effectiveTo: '2027-03-01', createdAt: `2026-11-0${id.length}`, coveredFeeTypes: ['tuition'], payer: {}, statusHistory: [],
  terms: { agreementType: 'fixed_total', totalAmount: 100000, allocation: [{ studentId: `${id}-s`, amount: 100000 }] }, ...o,
}) as any;
const invoice = (o: Record<string, unknown>) => ({
  status: 'issued', isActive: true, agreementChainId: 'a', grandTotal: 40000, amountPaid: 30000, amountDue: 10000, dueDate: '2026-11-01',
  issuedDate: '2026-11-20', lineItems: [{ agreementId: 'a', total: 40000 }], ...o,
}) as any;

function build() {
  const identity: any = {
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map([
      ['a-s', { fullName: 'Asha', gradeLevel: '3', status: 'active' }], ['bb-s', { fullName: 'Binod', gradeLevel: '5', status: 'withdrawn' }],
    ])),
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y', name: '2083', startDate: '2026-04-14', endDate: '2027-04-13' }]),
    getEnrollmentTypesForYear: jest.fn().mockResolvedValue(new Map()),
  };
  const fees: any = {
    listActiveForYear: jest.fn().mockResolvedValue([{ feeStructureId: 't', feeType: 'tuition', name: 'Tuition', amount: 1000, taxRate: 0, taxType: 'none', frequency: 'monthly', gradeLevels: [], isActive: true, effectiveFrom: '2026-04-14' }]),
    getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
  };
  const settings: any = { getCalendarSystem: jest.fn().mockResolvedValue('bikram_sambat') };
  const ddb: any = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: [] }) };
  const service = new AgreementsService(ddb, {} as any, identity, fees, settings);
  (service as any).queryGsi1All = jest.fn().mockResolvedValue([entity('a', { terms: { agreementType: 'fixed_total', totalAmount: 3000, allocation: [{ studentId: 'a-s', amount: 3000 }] } }), entity('bb')]);
  (service as any).queryStudentInvoicesExhaustive = jest.fn(async (_c: any, studentId: string) =>
    studentId === 'a-s' ? [invoice({ agreementChainId: 'a' })] : [invoice({ agreementChainId: 'bb', lineItems: [{ agreementId: 'bb', total: 40000 }], amountPaid: 0, amountDue: 40000 })]);
  return { service, identity };
}

describe('AgreementsService reports (#1486 #1487 #1488 #1509)', () => {
  it('schoolSummary: money in force, behind, left school, arrears, standard shortfall', async () => {
    const { service } = build();
    const s = await service.schoolSummary('s', ctx);
    expect(s.inForce).toEqual({ agreements: 2, students: 2, families: 0 });
    expect(s.money).toMatchObject({ agreed: 103000, billed: 80000, collected: 30000, outstanding: 50000, notYetBilled: 23000 });
    expect(s.counts).toMatchObject({ behind: 2, studentLeftSchool: 1, notBilledYet: 0 });
    expect(s.arrears.total).toBe(50000);
    expect(s.belowStandard.total).toBeGreaterThan(0);
    expect(s.byMonth).toEqual([{ month: '2083-08', billed: 80000, collected: 30000 }]);
  });

  it('listView: filters by grade, sorts by owed, pages by offset and carries the standard', async () => {
    const { service } = build();
    const all = await service.listView('s', ctx, { sort: 'owed', limit: 1 });
    expect(all.items.map((i) => i.id)).toEqual(['bb']);
    expect(all.hasMore).toBe(true);
    expect(all.items[0].standard).toBeDefined();
    const next = await service.listView('s', ctx, { sort: 'owed', limit: 1, cursor: all.lastEvaluatedKey });
    expect(next.items.map((i) => i.id)).toEqual(['a']);
    expect(next.hasMore).toBe(false);
    expect((await service.listView('s', ctx, { gradeLevel: '3' })).items.map((i) => i.id)).toEqual(['a']);
    expect((await service.listView('s', ctx, { studentId: 'bb-s' })).items.map((i) => i.id)).toEqual(['bb']);
    expect((await service.listView('s', ctx, { standing: 'behind', endsBefore: '2027-03-01' })).items).toEqual([]);
  });

  it('previewStandard refuses an inverted term and answers 503 when no year covers the term', async () => {
    const { service, identity } = build();
    const dto = { studentIds: ['a-s'], coveredFeeTypes: ['tuition'], effectiveFrom: '2026-11-17', effectiveTo: '2027-01-20' } as any;
    expect((await service.previewStandard('s', dto, ctx)).students[0]).toMatchObject({ studentId: 'a-s', total: 3000 });
    await expect(service.previewStandard('s', { ...dto, effectiveTo: '2026-01-01' }, ctx)).rejects.toMatchObject({ response: { code: 'INVALID_DATE_RANGE' } });
    identity.getAcademicYears.mockResolvedValue([]);
    await expect(service.previewStandard('s', dto, ctx)).rejects.toMatchObject({ response: { code: 'STANDARD_FEES_UNAVAILABLE' } });
  });
});
