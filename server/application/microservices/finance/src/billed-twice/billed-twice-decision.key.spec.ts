import { billedTwicePairKey, billedTwiceDecisionKey, normaliseInvoiceIds } from '../common/entities/billed-twice-decision.entity';

/** Deterministic PRNG (mulberry32) so a failure reproduces. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('billed-twice pair key (#2362)', () => {
  it('is a 64-hex sha256 and sits under the school in the sort key', () => {
    const key = billedTwicePairKey('stu-1', 'fee-1', ['inv-b', 'inv-a']);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(billedTwiceDecisionKey('sch-1', key)).toBe(`BILLED_TWICE#sch-1#${key}`);
  });

  it('pins the v1 canonical form so stored decisions keep matching', () => {
    expect(billedTwicePairKey('stu-1', 'fee-1', ['inv-b', 'inv-a'])).toBe(
      require('crypto').createHash('sha256').update('["v1","stu-1","fee-1",["inv-a","inv-b"]]').digest('hex'),
    );
  });

  it('ignores order and repeats, and changes with any change to the set, student or fee (seeded, 3000 cases)', () => {
    const next = rng(2362);
    const id = () => `inv-${Math.floor(next() * 1e9).toString(36)}`;
    for (let n = 0; n < 3000; n++) {
      const size = 2 + Math.floor(next() * 5);
      const ids = Array.from({ length: size }, id);
      const shuffled = [...ids, ids[0]].sort(() => next() - 0.5);
      const key = billedTwicePairKey('stu', 'fee', ids);
      expect(billedTwicePairKey('stu', 'fee', shuffled)).toBe(key);
      expect(normaliseInvoiceIds(shuffled)).toEqual([...new Set(ids)].sort());

      const grown = [...ids, `${id()}-extra`];
      expect(billedTwicePairKey('stu', 'fee', grown)).not.toBe(key);
      if (new Set(ids).size > 2) expect(billedTwicePairKey('stu', 'fee', [...new Set(ids)].slice(1))).not.toBe(key);
      expect(billedTwicePairKey('stu2', 'fee', ids)).not.toBe(key);
      expect(billedTwicePairKey('stu', 'fee2', ids)).not.toBe(key);
    }
  });

  it('cannot be forged by moving a separator between fields', () => {
    expect(billedTwicePairKey('a|b', 'c', ['x', 'y'])).not.toBe(billedTwicePairKey('a', 'b|c', ['x', 'y']));
  });
});
