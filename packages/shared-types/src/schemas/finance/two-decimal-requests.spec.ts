/**
 * FIN-3.15 — fee-structure, opening-balance, credit-note and refund-request
 * amounts have at most two decimals (whole paisa). Each schema is probed by
 * changing ONLY the amount on an otherwise valid request.
 */
import { createFeeStructureSchema, updateFeeStructureSchema } from './fee-structure.schema';
import { setOpeningBalanceSchema } from './student-account.schema';
import { createCreditNoteSchema, applyCreditNoteSchema } from './credit-note.schema';
import { createRefundRequestSchema } from './refund.schema';

type Probe = { name: string; ok: (amount: number) => boolean };

const probes: Probe[] = [
  {
    name: 'createFeeStructureSchema',
    ok: (amount) => {
      const base = {
        name: 'Tuition', academicYear: '2083', academicYearId: '00000000-0000-4000-8000-000000000001',
        feeType: 'tuition', amount, taxRate: 0, frequency: 'monthly', effectiveFrom: '2026-04-14',
      };
      return createFeeStructureSchema.safeParse(base).success;
    },
  },
  { name: 'updateFeeStructureSchema', ok: (amount) => updateFeeStructureSchema.safeParse({ amount }).success },
  { name: 'setOpeningBalanceSchema', ok: (amount) => setOpeningBalanceSchema.safeParse({ amount, asOf: '2026-01-01' }).success },
];

describe('FIN-3.15 — two-decimal request amounts', () => {
  it.each(probes)('$name accepts 1250.50 and refuses 1250.505', ({ ok }) => {
    expect(ok(1250.5)).toBe(true);
    expect(ok(1250.505)).toBe(false);
    expect(ok(0.001)).toBe(false);
  });

  it('the opening balance may still be 0', () => {
    expect(setOpeningBalanceSchema.safeParse({ amount: 0, asOf: '2026-01-01' }).success).toBe(true);
  });

  it('credit-note and refund-request amounts refuse sub-paisa', () => {
    for (const schema of [createCreditNoteSchema, applyCreditNoteSchema, createRefundRequestSchema]) {
      const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape ?? {};
      expect(Object.keys(shape)).toContain('amount');
      const amountSchema = shape.amount as { safeParse(v: unknown): { success: boolean } };
      expect(amountSchema.safeParse(10.01).success).toBe(true);
      expect(amountSchema.safeParse(10.005).success).toBe(false);
    }
  });
});
