/**
 * Money arithmetic in whole paisa (minor units).
 *
 * Amounts are stored as JS numbers with up to two decimals. Adding them as
 * floats drifts: 0.1 + 0.2 − 0.3 is 5.55e-17, and 50.10 + 50.20 is
 * 100.30000000000001. Every helper here converts to integer paisa, does the
 * arithmetic exactly, and converts back, so a sum of rupee amounts is always
 * a rupee amount.
 */

/** Scale to paisa without the float error of `n * 100` (1.005 * 100 is 100.49999999999999). */
function scaled(value: number): number {
  return Number((Math.abs(value) * 100).toPrecision(12));
}

/** Rupees → integer paisa, rounding half away from zero. */
export function toPaisa(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`toPaisa: not a finite amount (${value})`);
  }
  const paisa = Math.round(scaled(value));
  return value < 0 ? -paisa : paisa;
}

/** Integer paisa → rupees. */
export function fromPaisa(paisa: number): number {
  if (!Number.isSafeInteger(paisa)) {
    throw new RangeError(`fromPaisa: not a whole number of paisa (${paisa})`);
  }
  return paisa / 100;
}

/** Round to the nearest paisa, half away from zero. */
export function round2(value: number): number {
  return fromPaisa(toPaisa(value));
}

/** Exact sum of amounts. */
export function addMoney(...values: number[]): number {
  return fromPaisa(values.reduce((total, v) => total + toPaisa(v), 0));
}

/** Exact `a − b`. */
export function subMoney(a: number, b: number): number {
  return fromPaisa(toPaisa(a) - toPaisa(b));
}

/** Exact sum of `pick(item)` over a list. */
export function sumMoney<T>(items: readonly T[], pick: (item: T) => number): number {
  return fromPaisa(items.reduce((total, item) => total + toPaisa(pick(item)), 0));
}

/** −1, 0 or 1, comparing to the paisa. */
export function cmpMoney(a: number, b: number): -1 | 0 | 1 {
  const diff = toPaisa(a) - toPaisa(b);
  return diff === 0 ? 0 : diff < 0 ? -1 : 1;
}

/** True when the amount has no fraction of a paisa. */
export function isWholePaisa(value: number): boolean {
  return Number.isFinite(value) && Math.abs(scaled(value) - Math.round(scaled(value))) < 1e-6;
}
