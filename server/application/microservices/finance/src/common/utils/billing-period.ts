/**
 * The comparable form of a billing-period label, so the duplicate guard
 * cannot be passed by a trailing space, a doubled space, a change of case
 * or Devanagari digits ("Shrawan २०८२" is "shrawan 2082").
 */
export function normaliseBillingPeriod(label: string): string {
  return label
    .normalize('NFC')
    .replace(/[०-९]/g, d => String(d.charCodeAt(0) - 0x0966))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** The stored key, or the label normalised for rows written before the key existed. */
export function billingPeriodKeyOf(inv: { billingPeriod?: string; billingPeriodKey?: string }): string | undefined {
  if (inv.billingPeriodKey) return inv.billingPeriodKey;
  return inv.billingPeriod ? normaliseBillingPeriod(inv.billingPeriod) : undefined;
}
