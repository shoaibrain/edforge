/**
 * `buildFeeFamilies` — which fee structure ids count as the same fee when
 * the billing guards decide whether a fee is already billed.
 */

import { buildFeeFamilies, feeFamilyOf, type FeeFamilyRow } from './fee-families';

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

  it('an inactive row with the same key is not a copy by key alone', () => {
    const rows = [fee('a'), fee('b', { isActive: false })];

    expect(ids(buildFeeFamilies(rows, ['a']).get('a'))).toEqual(['a']);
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
});
