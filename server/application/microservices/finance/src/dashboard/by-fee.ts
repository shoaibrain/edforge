import { fromPaisa } from '../common/utils/money';

interface FeeLine {
  total: number;
  feeType?: string;
  feeStructureId?: string;
  description?: string;
  isCustom?: boolean;
}

/**
 * A bill's amount shared over its lines in proportion to their totals. The
 * shares are whole paisa and always add up to the amount, so figures split by
 * fee add up to the figures that were not split.
 */
export function splitByLines(paisa: number, lines: readonly FeeLine[]): number[] {
  if (lines.length === 0) return [];
  const weights = lines.map((l) => Math.max(0, l.total || 0));
  const total = weights.reduce((s, w) => s + w, 0);
  if (!(total > 0)) return lines.map((_, i) => (i === 0 ? paisa : 0));
  const exact = weights.map((w) => (paisa * w) / total);
  const shares = exact.map(Math.floor);
  let left = paisa - shares.reduce((s, x) => s + x, 0);
  const byRemainder = exact.map((x, i) => [x - shares[i], i] as const).sort(([a, i], [b, j]) => b - a || i - j);
  for (const [, i] of byRemainder) {
    if (left <= 0) break;
    shares[i]++;
    left--;
  }
  return shares;
}

/** The part of a bill's amount that belongs to `feeType`; a line with no type is `other`. */
export function feeShare(paisa: number, lines: readonly FeeLine[], feeType: string): number {
  return splitByLines(paisa, lines).reduce((s, share, i) => ((lines[i].feeType || 'other') === feeType ? s + share : s), 0);
}

/** What one fee has billed that is not due yet. `name` is the fee's name on the bills. */
export interface NotDueFee {
  feeType: string;
  name?: string;
  amount: number;
  firstDueDate: string;
}

export type NotDueTally = Map<string, { feeType: string; name?: string; paisa: number; firstDueDate: string }>;

export function addNotDue(map: NotDueTally, owedPaisa: number, lines: readonly FeeLine[], dueDate: string): void {
  const due = dueDate.slice(0, 10);
  const shares = splitByLines(owedPaisa, lines);
  const parts = lines.length ? lines.map((line, i) => ({ line, paisa: shares[i] })) : [{ line: { total: 0 } as FeeLine, paisa: owedPaisa }];
  for (const { line, paisa } of parts) {
    if (paisa === 0) continue;
    const feeType = line.feeType || 'other';
    const key = (!line.isCustom && line.feeStructureId) || `${feeType}\u0000${line.description ?? ''}`;
    const row = map.get(key) ?? { feeType, name: line.description, paisa: 0, firstDueDate: due };
    row.paisa += paisa;
    if (due < row.firstDueDate) row.firstDueDate = due;
    map.set(key, row);
  }
}

/** Largest first. */
export function notDueRows(map: NotDueTally): NotDueFee[] {
  return [...map.values()]
    .sort((a, b) => b.paisa - a.paisa || (a.name ?? '').localeCompare(b.name ?? ''))
    .map(({ feeType, name, paisa, firstDueDate }) => ({ feeType, ...(name ? { name } : {}), amount: fromPaisa(paisa), firstDueDate }));
}
