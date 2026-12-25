/**
 * `buildFeeFamilies` — which fee structure ids count as the same fee when
 * the billing guards decide whether a fee is already billed.
 */

import { buildFeeFamilies, feeFamilyOf, type FeeFamilyRow } from './fee-families';
import { findPossibleDuplicates } from './fee-reports';
import { feeRuleFromCatalog, findBilledTwice } from '../invoices/billed-twice';
import { findPeriodDuplicate } from '../invoices/invoices.service';

const fee = (feeStructureId: string, over: Partial<FeeFamilyRow> = {}): FeeFamilyRow => ({
  feeStructureId,
  schoolId: 'school-1',
  academicYear: '2083',
  name: 'Tuition Fee',
  feeType: 'tuition',
  amount: 2500,
  frequency: 'monthly',
  gradeLevels: ['1'],
  isActive: true,
  ...over,
});

const ids = (set: ReadonlySet<string> | undefined) => [...(set ?? [])].sort();

describe('buildFeeFamilies', () => {
  it('a fee with no copies or versions is its own family', () => {
    const families = buildFeeFamilies([fee('a'), fee('b', { name: 'Exam Fee' })], ['a']);

    expect(ids(families.get('a'))).toEqual(['a']);
  });

  it('identical active copies are one family, whichever copy is requested', () => {
    const rows = [fee('a'), fee('b', { name: '  tuition  FEE ' }), fee('c', { amount: 3000 })];

    expect(ids(buildFeeFamilies(rows, ['b']).get('b'))).toEqual(['a', 'b']);
  });

  it('a retired fee and an identical live one are one family', () => {
    const rows = [fee('a'), fee('b', { isActive: false })];

    expect(ids(buildFeeFamilies(rows, ['a']).get('a'))).toEqual(['a', 'b']);
  });

  it('a fee retired before its year was renamed and the one created after are one family', () => {
    const rows = [
      fee('old', { isActive: false, academicYearId: 'ay-1', amount: 2000 }),
      fee('new', { academicYear: '2083-academic-year', academicYearId: 'ay-1' }),
    ];

    expect(ids(buildFeeFamilies(rows, ['new']).get('new'))).toEqual(['new', 'old']);
  });

  it('the same fee in two years stays two families', () => {
    const rows = [fee('a', { academicYearId: 'ay-1' }), fee('b', { academicYear: '2084', academicYearId: 'ay-2' })];

    expect(ids(buildFeeFamilies(rows, ['b']).get('b'))).toEqual(['b']);
  });

  it('a deleted fee and an identical one created after it are one family (F-10.3)', () => {
    const rows = [fee('deleted', { isActive: false, deletedAt: '2026-11-01T00:00:00.000Z' }), fee('recreated')];

    expect(ids(buildFeeFamilies(rows, ['recreated']).get('recreated'))).toEqual(['deleted', 'recreated']);
  });

  it('a copy retired by the dedupe script joins the kept fee', () => {
    const rows = [fee('kept'), fee('retired', { isActive: false, duplicateOfFeeStructureId: 'kept' })];

    expect(ids(buildFeeFamilies(rows, ['kept']).get('kept'))).toEqual(['kept', 'retired']);
  });

  it('every version of a fee is one family', () => {
    const rows = [
      fee('v1', { isActive: false }),
      fee('v2', { isActive: false, amount: 2600, versionParentId: 'v1' }),
      fee('v3', { amount: 2700, versionParentId: 'v1' }),
    ];

    expect(ids(buildFeeFamilies(rows, ['v3']).get('v3'))).toEqual(['v1', 'v2', 'v3']);
  });

  it('links are followed transitively: a retired copy of an edited fee is in the edit\'s family', () => {
    const rows = [
      fee('root', { isActive: false }),
      fee('copy', { isActive: false, duplicateOfFeeStructureId: 'root' }),
      fee('edit', { amount: 2600, versionParentId: 'root' }),
      fee('edit-copy', { amount: 2600 }),
    ];

    expect(ids(buildFeeFamilies(rows, ['edit-copy']).get('edit-copy'))).toEqual(['copy', 'edit', 'edit-copy', 'root']);
  });

  it('a requested id missing from the rows is still its own family', () => {
    expect(ids(buildFeeFamilies([], ['ghost']).get('ghost'))).toEqual(['ghost']);
  });

  it('only requested ids are keys', () => {
    const families = buildFeeFamilies([fee('a'), fee('b')], ['a']);

    expect([...families.keys()]).toEqual(['a']);
  });
});

describe('feeFamilyOf', () => {
  it('falls back to the id itself when there is no family map or no entry', () => {
    expect(ids(feeFamilyOf('x'))).toEqual(['x']);
    expect(ids(feeFamilyOf('x', new Map()))).toEqual(['x']);
  });

  describe('a deleted fee joins its replacement (review M2)', () => {
    const row = (id: string, amount: number, extra: Record<string, unknown> = {}) => ({
      feeStructureId: id, schoolId: 's', academicYear: '2082-83', name: 'Computer Lab', feeType: 'lab',
      amount, frequency: 'monthly', isActive: true, ...extra,
    });

    it('re-created with a corrected amount (probe P4)', () => {
      const fam = buildFeeFamilies([row('old', 500, { isActive: false, deletedAt: '2026-08-01' }), row('new', 600)], ['new']);
      expect([...fam.get('new')!].sort()).toEqual(['new', 'old']);
    });

    it('re-created with a different tax rate or name spacing', () => {
      const fam = buildFeeFamilies(
        [row('old', 500, { isActive: false, deletedAt: '2026-08-01' }), row('new', 500, { name: ' computer  lab', taxRate: 13 })],
        ['new'],
      );
      expect(fam.get('new')!.has('old')).toBe(true);
    });

    it('not when grades, enrollment types or frequency differ', () => {
      const deleted = row('old', 500, { isActive: false, deletedAt: '2026-08-01', gradeLevels: ['1'] });
      for (const live of [row('g2', 500, { gradeLevels: ['2'] }), row('nt', 500, { gradeLevels: ['1'], enrollmentTypes: ['transfer'] }), row('q', 500, { gradeLevels: ['1'], frequency: 'quarterly' })]) {
        expect(buildFeeFamilies([deleted, live], [live.feeStructureId]).get(live.feeStructureId)!.has('old')).toBe(false);
      }
    });

    it('not when two live fees could be its replacement: they are distinct fees', () => {
      const fam = buildFeeFamilies(
        [row('old', 500, { isActive: false, deletedAt: '2026-08-01' }), row('a', 600), row('b', 700)],
        ['a', 'b'],
      );
      expect(fam.get('a')!.has('old')).toBe(false);
      expect(fam.get('a')!.has('b')).toBe(false);
    });

    it('a retired (not deleted) fee re-created with a corrected amount', () => {
      const fam = buildFeeFamilies([row('off', 500, { isActive: false }), row('new', 600)], ['new']);
      expect(fam.get('new')!.has('off')).toBe(true);
    });
  });
});

describe('a retired fee and its replacement: what is and is not blocked', () => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    feeStructureId: id, schoolId: 's', academicYear: '2083', name: 'Library', feeType: 'lab',
    amount: 500, frequency: 'monthly', isActive: true, ...over,
  });
  const invoice = (feeStructureId: string, billingPeriod: string) => ({
    invoiceId: `inv-${feeStructureId}-${billingPeriod}`, invoiceNumber: `N-${feeStructureId}-${billingPeriod}`,
    studentId: 'u1', status: 'issued', billingPeriod, lineItems: [{ feeStructureId, total: 500 }],
  });
  const retired = row('old', { isActive: false });
  const duplicate = (next: ReturnType<typeof row>, period: string) =>
    findPeriodDuplicate([invoice('old', 'Poush 2083')], ['new'], period, undefined, buildFeeFamilies([retired, next], ['new']));

  it('blocks the same month, not a later one', () => {
    expect(duplicate(row('new', { amount: 600 }), 'Poush 2083')).toBeDefined();
    expect(duplicate(row('new', { amount: 600 }), 'Magh 2083')).toBeUndefined();
  });

  it('does not block a charge with another name, type, frequency or grade', () => {
    for (const over of [{ name: 'Library deposit' }, { feeType: 'other' }, { frequency: 'quarterly' }, { gradeLevels: ['2'] }]) {
      expect(duplicate(row('new', { amount: 600, ...over }), 'Poush 2083')).toBeUndefined();
    }
  });

  it('families already billed twice show in both duplicate reports', () => {
    const catalog = [retired, row('new', { amount: 600 })] as any;
    const invoices = [invoice('old', 'Poush 2083'), invoice('new', 'Poush 2083')] as any;
    expect(findPossibleDuplicates(catalog, invoices)).toHaveLength(1);
    expect(findBilledTwice(invoices, feeRuleFromCatalog(catalog))).toHaveLength(1);
    expect(findPossibleDuplicates(catalog, [invoices[0], invoice('new', 'Magh 2083')] as any)).toEqual([]);
  });
});
