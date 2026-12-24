import { draftDuplicatesResponseSchema } from './draft-duplicates.schema';

const response = {
  schoolId: 'school-1',
  gradeLevel: '4',
  billingPeriod: 'Mangsir 2083',
  draftCount: 32,
  studentCount: 1,
  familyCount: 1,
  familiesKnown: true,
  pairCount: 1,
  extraAmount: 1500,
  items: [
    {
      studentId: 'stu-1',
      studentName: 'Student One',
      familyId: 'fam-1',
      feeStructureId: 'fs-tuition',
      feeName: 'Tuition',
      reason: 'same_period',
      billingPeriod: 'Mangsir 2083',
      draftInvoices: [{ invoiceId: 'inv-9', invoiceNumber: 'INV-9', status: 'draft', amount: 1500 }],
      clashingInvoices: [{ invoiceId: 'inv-2', invoiceNumber: 'INV-2', status: 'issued', amount: 1500 }],
      keepInvoiceId: 'inv-2',
      extraAmount: 1500,
    },
  ],
  truncated: false,
};

describe('draftDuplicatesResponseSchema', () => {
  it('accepts the response the run check returns', () => {
    expect(draftDuplicatesResponseSchema.parse(response)).toEqual(response);
  });

  it('accepts an item with no family and no period (a one-time fee repeat)', () => {
    const { familyId: _f, billingPeriod: _p, ...item } = response.items[0];
    const out = draftDuplicatesResponseSchema.safeParse({ ...response, items: [{ ...item, reason: 'one_time_repeat' }] });
    expect(out.success).toBe(true);
  });

  it('rejects an unknown reason or invoice status', () => {
    const badReason = { ...response, items: [{ ...response.items[0], reason: 'other' }] };
    const badStatus = {
      ...response,
      items: [{ ...response.items[0], draftInvoices: [{ ...response.items[0].draftInvoices[0], status: 'void' }] }],
    };
    expect(draftDuplicatesResponseSchema.safeParse(badReason).success).toBe(false);
    expect(draftDuplicatesResponseSchema.safeParse(badStatus).success).toBe(false);
  });

  it('rejects a response missing truncated or familiesKnown', () => {
    const { truncated: _t, ...noTruncated } = response;
    const { familiesKnown: _k, ...noFamiliesKnown } = response;
    expect(draftDuplicatesResponseSchema.safeParse(noTruncated).success).toBe(false);
    expect(draftDuplicatesResponseSchema.safeParse(noFamiliesKnown).success).toBe(false);
  });
});
