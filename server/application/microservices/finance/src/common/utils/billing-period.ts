/**
 * The comparable form of a billing-period label, so the duplicate guard
 * cannot be passed by a trailing space, a doubled space, a change of case,
 * Devanagari or full-width digits ("Shrawan २०८२" is "shrawan 2082"),
 * invisible zero-width characters, an en or em dash, or the spacing around
 * a dash ("Lab - Shrawan" is "Lab-Shrawan"). A label of only spaces is "".
 */
export function normaliseBillingPeriod(label: string): string {
  return label
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[०-९]/g, d => String(d.charCodeAt(0) - 0x0966))
    .replace(/[‐-―−]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** The stored key, or the label normalised for rows written before the key existed. */
export function billingPeriodKeyOf(inv: { billingPeriod?: string; billingPeriodKey?: string }): string | undefined {
  if (inv.billingPeriodKey) return inv.billingPeriodKey;
  return inv.billingPeriod ? normaliseBillingPeriod(inv.billingPeriod) : undefined;
}

/** #1515 follow-up — the days a label covers ("YYYY-MM-DD..YYYY-MM-DD"), or undefined when unknown. */
export type PeriodRangeOf = (label: string | undefined) => string | undefined;

function rangesOverlap(a: string, b: string): boolean {
  const [aStart, aEnd] = a.split('..');
  const [bStart, bEnd] = b.split('..');
  return aStart <= bEnd && bStart <= aEnd;
}

/**
 * Whether an invoice bills the requested period: the same label, or, when
 * both resolve to days, periods that share a day. The invoice's stored range
 * is used when it has one, else its label is resolved like the request's.
 */
export function billsPeriod(
  inv: { billingPeriod?: string; billingPeriodKey?: string; billingPeriodRange?: string },
  requested: { key: string; range?: string },
  rangeOf?: PeriodRangeOf,
): boolean {
  if (billingPeriodKeyOf(inv) === requested.key) return true;
  if (!requested.range) return false;
  const range = inv.billingPeriodRange ?? rangeOf?.(inv.billingPeriod);
  return !!range && rangesOverlap(range, requested.range);
}

/** The period part of a claim: the days when known, so two spellings of one period claim one row. */
export function claimPeriodKeyOf(inv: { billingPeriodKey?: string; billingPeriodRange?: string }): string | undefined {
  return inv.billingPeriodRange ? `@${inv.billingPeriodRange}` : inv.billingPeriodKey;
}
