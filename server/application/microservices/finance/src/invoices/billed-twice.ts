import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import { billedOnce } from '../common/utils/varying-fees';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { billingPeriodKeyOf } from '../common/utils/billing-period';
import { toPaisa } from '../common/utils/money';
import { buildFeeFamilies } from '../fee-structures/fee-families';

export type BilledTwiceInvoice = Pick<
  InvoiceEntity,
  'invoiceId' | 'invoiceNumber' | 'studentId' | 'status' | 'billingPeriod' | 'billingPeriodKey'
> &
  Partial<Pick<InvoiceEntity, 'studentName' | 'issuedDate' | 'createdAt' | 'amountPaid'>> & {
    lineItems?: ReadonlyArray<{ feeStructureId?: string; total: number }>;
  };

/** How the rule sees fees: which ids are one fee, and which fees are billed once. */
export interface FeeRule {
  /** The id standing for every copy and version of the fee; the id itself when unknown. */
  feeKeyOf(feeStructureId: string): string;
  /** Fee keys billed once (one-time or annual): any two live invoices clash, whatever their period. */
  onceFees: ReadonlySet<string>;
}

export interface BilledTwiceCopy<I extends BilledTwiceInvoice = BilledTwiceInvoice> {
  invoice: I;
  /** The fee's line totals on this invoice, in paisa. */
  amountMinor: number;
}

export interface BilledTwiceGroup<I extends BilledTwiceInvoice = BilledTwiceInvoice> {
  studentId: string;
  feeKey: string;
  /** The fee structure ids the copies were billed under. */
  feeStructureIds: string[];
  reason: 'same_period' | 'one_time_repeat';
  /** The period key, for a recurring fee. */
  billingPeriodKey?: string;
  /** Every live invoice carrying the fee, the kept copy first. */
  copies: Array<BilledTwiceCopy<I>>;
  keep: BilledTwiceCopy<I>;
  extras: Array<BilledTwiceCopy<I>>;
  /** Σ extras' amountMinor, in paisa. */
  extraMinor: number;
}

const DEAD = new Set(['cancelled', 'written_off']);

/** One fee per family root; a fee is billed once when its live row (else any row) is one-time or annual. */
export function feeRuleFromCatalog(catalog: readonly FeeStructureEntity[]): FeeRule {
  const families = buildFeeFamilies(catalog, catalog.map((fs) => fs.feeStructureId));
  const rootOf = new Map<string, string>();
  for (const fs of catalog) rootOf.set(fs.feeStructureId, [...(families.get(fs.feeStructureId) ?? [fs.feeStructureId])].sort()[0]);
  const once = new Map<string, boolean>();
  const live = new Set<string>();
  for (const fs of catalog) {
    const root = rootOf.get(fs.feeStructureId)!;
    const isLive = fs.isActive && !fs.deletedAt;
    if (!once.has(root) || (isLive && !live.has(root))) once.set(root, billedOnce(fs));
    if (isLive) live.add(root);
  }
  return {
    feeKeyOf: (id) => rootOf.get(id) ?? id,
    onceFees: new Set([...once].filter(([, v]) => v).map(([k]) => k)),
  };
}

const at = (i: BilledTwiceInvoice): string => i.issuedDate || i.createdAt || '';

/**
 * Oldest first: an invoice holding a payment is kept, so the family's money
 * stays where it is; else an issued one before a draft; else the oldest.
 */
function order<I extends BilledTwiceInvoice>(copies: Array<BilledTwiceCopy<I>>): Array<BilledTwiceCopy<I>> {
  const sorted = [...copies].sort(
    (a, b) =>
      at(a.invoice).localeCompare(at(b.invoice)) ||
      a.invoice.invoiceNumber.localeCompare(b.invoice.invoiceNumber) ||
      a.invoice.invoiceId.localeCompare(b.invoice.invoiceId),
  );
  const keep =
    sorted.find((c) => (c.invoice.amountPaid ?? 0) > 0) ?? sorted.find((c) => c.invoice.status !== 'draft') ?? sorted[0];
  return [keep, ...sorted.filter((c) => c !== keep)];
}

/**
 * A fee a student carries on more than one live invoice (not cancelled or
 * written off; drafts count) where it should be once: a once-billed fee on
 * any two, or any fee twice in one billing period. A recurring fee on an
 * invoice with no period is not compared. Two lines of one fee on one
 * invoice are one copy.
 */
export function findBilledTwice<I extends BilledTwiceInvoice>(invoices: readonly I[], rule: FeeRule): Array<BilledTwiceGroup<I>> {
  const groups = new Map<
    string,
    { studentId: string; feeKey: string; once: boolean; period?: string; ids: Set<string>; byInvoice: Map<string, BilledTwiceCopy<I>> }
  >();
  for (const inv of invoices) {
    if (DEAD.has(inv.status)) continue;
    const period = billingPeriodKeyOf(inv);
    for (const line of inv.lineItems ?? []) {
      if (!line.feeStructureId) continue;
      const feeKey = rule.feeKeyOf(line.feeStructureId);
      const once = rule.onceFees.has(feeKey);
      if (!once && !period) continue;
      const key = `${inv.studentId}\u0000${feeKey}\u0000${once ? '' : period}`;
      let g = groups.get(key);
      if (!g) {
        g = { studentId: inv.studentId, feeKey, once, ...(once ? {} : { period }), ids: new Set(), byInvoice: new Map() };
        groups.set(key, g);
      }
      g.ids.add(line.feeStructureId);
      const copy = g.byInvoice.get(inv.invoiceId) ?? { invoice: inv, amountMinor: 0 };
      copy.amountMinor += toPaisa(line.total ?? 0);
      g.byInvoice.set(inv.invoiceId, copy);
    }
  }
  const out: Array<BilledTwiceGroup<I>> = [];
  for (const g of groups.values()) {
    if (g.byInvoice.size < 2) continue;
    const copies = order([...g.byInvoice.values()]);
    const extras = copies.slice(1);
    out.push({
      studentId: g.studentId,
      feeKey: g.feeKey,
      feeStructureIds: [...g.ids].sort(),
      reason: g.once ? 'one_time_repeat' : 'same_period',
      ...(g.period ? { billingPeriodKey: g.period } : {}),
      copies,
      keep: copies[0],
      extras,
      extraMinor: extras.reduce((n, c) => n + c.amountMinor, 0),
    });
  }
  return out.sort(
    (a, b) => a.studentId.localeCompare(b.studentId) || a.feeKey.localeCompare(b.feeKey) || (a.billingPeriodKey ?? '').localeCompare(b.billingPeriodKey ?? ''),
  );
}
