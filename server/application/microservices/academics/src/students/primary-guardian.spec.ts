import { withPrimaryGuardian } from './primary-guardian';

describe('withPrimaryGuardian (#514)', () => {
  it('makes the first guardian primary when none is', () => {
    expect(withPrimaryGuardian([{ isPrimary: false }, { isPrimary: false }]).map((g) => g.isPrimary)).toEqual([true, false]);
  });

  it('treats an omitted flag as not primary', () => {
    expect(withPrimaryGuardian([{}, {}] as { isPrimary?: boolean }[]).map((g) => g.isPrimary)).toEqual([true, false]);
  });

  it('leaves a list that already has a primary unchanged', () => {
    const list = [{ isPrimary: false }, { isPrimary: true }];
    expect(withPrimaryGuardian(list)).toBe(list);
  });

  it('returns an empty list as is', () => {
    expect(withPrimaryGuardian([])).toEqual([]);
  });
});
