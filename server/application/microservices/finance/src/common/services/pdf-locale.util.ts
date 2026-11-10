/**
 * Resolve the format locale from a template's `labelLanguages`.
 *
 * Defensive on purpose: `labelLanguages` arrives from identity as part of a
 * `Record<string, unknown>` template config, so an operator-authored template
 * or a shape drift would otherwise crash every PDF request with a
 * `Cannot read properties of undefined (reading '0')` 500.
 *
 * Rules:
 *   - Non-array OR empty → `'en-US'` (safest fallback; matches the GENERIC
 *     descriptor default and the V1 `formatCurrency` locale for NPR).
 *   - Primary language `'ne'` → `'ne-NP'` (pairs with
 *     `template.numberFormat: 'south-asian'` for Nepali grouping).
 *   - Otherwise → `'en-US'`.
 *
 * Two older copies of this function still live in `invoices.service.ts` and
 * `bulk-ops/workers/bulk-invoice-pdf-export.worker.ts`. They are deliberately
 * left alone here rather than refactored on the same change that ships a new
 * document type to a live school; consolidating them is tracked separately.
 */
export function resolvePrimaryLocale(labelLanguages: unknown): string {
  if (!Array.isArray(labelLanguages) || labelLanguages.length === 0) {
    return 'en-US';
  }
  return labelLanguages[0] === 'ne' ? 'ne-NP' : 'en-US';
}
