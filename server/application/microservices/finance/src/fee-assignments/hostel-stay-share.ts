/**
 * #1947 — what a boarder owes of a hostel fee for a billing period the stay
 * covers only in part.
 *
 * Whole days, counted inclusively on both ends, in AD ISO dates. The share is
 * the fee times the covered days over the period's days, in integer paisa,
 * rounded half up. All the stays that touch the period are measured together
 * and rounded once, so two stays that together fill a period bill exactly the
 * fee, never a paisa more or less, however they are split.
 */

export interface DayRange {
  start: string;
  end: string;
}

/** A stay's days; open while `to` is absent. */
export interface StayWindow {
  from: string;
  to?: string;
}

export interface HostelStayShare {
  periodDays: number;
  coveredDays: number;
  feePaisa: number;
  sharePaisa: number;
  /** What the stay does not use of the fee: `feePaisa - sharePaisa`. */
  discountPaisa: number;
}

const DAY_MS = 86_400_000;

function dayNumber(isoDate: string): number {
  const ms = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(ms)) throw new RangeError(`hostel stay share: not a date (${isoDate})`);
  return Math.floor(ms / DAY_MS);
}

/** The days of the period the stays cover, each day counted once. */
export function coveredDays(period: DayRange, stays: readonly StayWindow[]): number {
  const first = dayNumber(period.start);
  const last = dayNumber(period.end);
  const runs = stays
    .map(s => ({ from: Math.max(dayNumber(s.from), first), to: Math.min(s.to ? dayNumber(s.to) : last, last) }))
    .filter(r => r.from <= r.to)
    .sort((a, b) => a.from - b.from);
  let total = 0;
  let reached = first - 1;
  for (const run of runs) {
    const from = Math.max(run.from, reached + 1);
    if (run.to >= from) total += run.to - from + 1;
    reached = Math.max(reached, run.to);
  }
  return total;
}

/** `fee * covered / period` in whole paisa, rounded half up, in integer arithmetic. */
export function proRatedPaisa(feePaisa: number, covered: number, periodDays: number): number {
  if (!Number.isSafeInteger(feePaisa) || feePaisa < 0) throw new RangeError(`hostel stay share: bad fee (${feePaisa})`);
  if (!Number.isSafeInteger(periodDays) || periodDays < 1) throw new RangeError(`hostel stay share: bad period (${periodDays})`);
  if (!Number.isSafeInteger(covered) || covered < 0 || covered > periodDays) throw new RangeError(`hostel stay share: bad covered days (${covered})`);
  const numerator = 2 * feePaisa * covered + periodDays;
  if (!Number.isSafeInteger(numerator)) throw new RangeError('hostel stay share: amount too large');
  return Math.floor(numerator / (2 * periodDays));
}

/** The stays' share of the fee for the period, or null when no stay touches it. */
export function hostelStayShare(feePaisa: number, period: DayRange, stays: readonly StayWindow[]): HostelStayShare | null {
  const periodDays = dayNumber(period.end) - dayNumber(period.start) + 1;
  if (periodDays < 1) throw new RangeError('hostel stay share: the period ends before it starts');
  const covered = coveredDays(period, stays);
  if (covered === 0) return null;
  const sharePaisa = proRatedPaisa(feePaisa, covered, periodDays);
  return { periodDays, coveredDays: covered, feePaisa, sharePaisa, discountPaisa: feePaisa - sharePaisa };
}
