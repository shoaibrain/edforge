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
