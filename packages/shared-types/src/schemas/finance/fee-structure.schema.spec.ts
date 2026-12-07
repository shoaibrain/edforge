import { feeStructureUsageQuerySchema, feeStructureUsageResponseSchema } from './fee-structure.schema';

describe('fee structure usage', () => {
  it('query: the year label or its id is required', () => {
    expect(feeStructureUsageQuerySchema.safeParse({ academicYear: '2083' }).success).toBe(true);
    expect(feeStructureUsageQuerySchema.safeParse({ academicYearId: 'year-1' }).success).toBe(true);
    expect(feeStructureUsageQuerySchema.safeParse({}).success).toBe(false);
  });

  it('response: one row per fee family, agreements optional', () => {
    const item = {
      familyId: 'fee-1',
      feeStructureIds: ['fee-1', 'fee-2'],
      currentFeeStructureId: 'fee-2',
      invoices: 3,
      students: 2,
      billed: 4500,
      paid: 1500.5,
      drafts: 1,
      draftTotal: 1500,
      draftsAtOldVersion: 1,
      neverBilled: false,
    };
    const parsed = feeStructureUsageResponseSchema.parse({
      schoolId: 'school-1', academicYear: '2083', items: [item, { ...item, agreements: 2 }], truncated: false,
    });
    expect(parsed.items[0].agreements).toBeUndefined();
    expect(parsed.items[1].agreements).toBe(2);
    expect(feeStructureUsageResponseSchema.safeParse({ schoolId: 's', academicYear: '2083', items: [{ ...item, invoices: 1.5 }], truncated: false }).success).toBe(false);
  });
});
