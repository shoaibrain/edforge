import {
  addMoney,
  cmpMoney,
  fromPaisa,
  isWholePaisa,
  round2,
  subMoney,
  sumMoney,
  toPaisa,
} from './money';

/** Deterministic generator so a failure reproduces from its seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('money', () => {
  describe('toPaisa / fromPaisa', () => {
    it.each([
      [0, 0],
      [1, 100],
      [0.1, 10],
      [0.01, 1],
      [1.005, 101],
      [2.675, 268],
      [-1.005, -101],
      [61500, 6150000],
      [10_000_000, 1_000_000_000],
    ])('toPaisa(%p) = %p', (rupees, paisa) => {
      expect(toPaisa(rupees)).toBe(paisa);
    });

    it('round-trips every two-decimal amount', () => {
      for (let paisa = -100_000; paisa <= 100_000; paisa += 7) {
        expect(toPaisa(fromPaisa(paisa))).toBe(paisa);
      }
    });

    it('refuses non-finite amounts and fractional paisa', () => {
      expect(() => toPaisa(Number.NaN)).toThrow(RangeError);
      expect(() => toPaisa(Infinity)).toThrow(RangeError);
      expect(() => fromPaisa(1.5)).toThrow(RangeError);
    });
  });

  describe('exact arithmetic where floats drift', () => {
    it('0.1 + 0.2 − 0.3 is exactly 0', () => {
      expect(subMoney(addMoney(0.1, 0.2), 0.3)).toBe(0);
      expect(0.1 + 0.2 - 0.3).not.toBe(0);
    });

    it('50.10 + 50.20 is exactly 100.30', () => {
      expect(addMoney(50.1, 50.2)).toBe(100.3);
      expect(cmpMoney(addMoney(50.1, 50.2), 100.3)).toBe(0);
      expect(50.1 + 50.2 > 100.3).toBe(true);
    });

    it('100.30 − 50.10 leaves exactly 50.20 refundable', () => {
      expect(subMoney(100.3, 50.1)).toBe(50.2);
    });

    it('sums a list through a picker', () => {
      expect(sumMoney([{ a: 0.1 }, { a: 0.2 }, { a: 0.7 }], (x) => x.a)).toBe(1);
    });
  });

  describe('round2', () => {
    it.each([
      [1.005, 1.01],
      [1.004, 1],
      [-1.005, -1.01],
      [2.345, 2.35],
      [0.005, 0.01],
    ])('round2(%p) = %p', (value, expected) => {
      expect(round2(value)).toBe(expected);
    });
  });

  describe('isWholePaisa', () => {
    it.each([
      [10.01, true],
      [10, true],
      [100.3, true],
      [10.005, false],
      [0.001, false],
      [Number.NaN, false],
    ])('isWholePaisa(%p) = %p', (value, expected) => {
      expect(isWholePaisa(value)).toBe(expected);
    });
  });

  describe('property: agrees with integer arithmetic', () => {
    it('for 5,000 random sequences of two-decimal amounts', () => {
      const next = rng(20261112);
      for (let run = 0; run < 5000; run++) {
        const count = 1 + Math.floor(next() * 12);
        const paisa = Array.from({ length: count }, () => Math.round((next() - 0.3) * 10_000_000));
        const rupees = paisa.map(fromPaisa);
        const expected = paisa.reduce((s, p) => s + p, 0);
        expect(toPaisa(addMoney(...rupees))).toBe(expected);
        expect(toPaisa(sumMoney(rupees, (r) => r))).toBe(expected);
        const [first, ...rest] = rupees;
        const diff = rest.reduce((acc, r) => subMoney(acc, r), first);
        expect(toPaisa(diff)).toBe(paisa[0] - paisa.slice(1).reduce((s, p) => s + p, 0));
      }
    });
  });
});
