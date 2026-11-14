/**
 * Row predicates shared by the reconciliation checks and the backfills that
 * clear them. A backfill and its check use the same predicate, so after the
 * backfill's --apply the check reads 0.
 */
import { normaliseBillingPeriod } from '../../application/microservices/finance/src/common/utils/billing-period';
import { EntityKeyBuilder } from '../../application/microservices/finance/src/common/entities/base.entity';

/** The key the service would store for this row, or undefined when it has no usable label. */
export function expectedBillingPeriodKey(row: { billingPeriod?: unknown }): string | undefined {
  if (typeof row.billingPeriod !== 'string') return undefined;
  return normaliseBillingPeriod(row.billingPeriod) || undefined;
}

/** True when the row has a label but no stored key: what the backfill fills and the check reports. */
export function needsBillingPeriodKey(row: { billingPeriod?: unknown; billingPeriodKey?: unknown }): boolean {
  if (expectedBillingPeriodKey(row) === undefined) return false;
  return typeof row.billingPeriodKey !== 'string' || row.billingPeriodKey === '';
}

export interface InvoiceNumberRow {
  tenantId: string;
  entityKey?: string;
  invoiceId: string;
  invoiceNumber?: string;
  schoolId: string;
  status?: string;
  isActive?: boolean;
  createdAt?: string;
}

export interface DuplicateGroup<T extends InvoiceNumberRow = InvoiceNumberRow> {
  tenantId: string;
  schoolId: string;
  invoiceNumber: string;
  invoices: T[];
}

const groupKey = (tenantId: string, entityKey: string) => `${tenantId}|${entityKey}`;

export function claimKeyOf(inv: Pick<InvoiceNumberRow, 'schoolId' | 'invoiceNumber'>): string | undefined {
  if (!inv.invoiceNumber || !inv.schoolId) return undefined;
  return EntityKeyBuilder.invoiceNumber(inv.schoolId, inv.invoiceNumber);
}

/** Invoice numbers held by more than one invoice at the same school, oldest invoice first. */
export function findDuplicateInvoiceNumbers<T extends InvoiceNumberRow>(invoices: T[]): DuplicateGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const inv of invoices) {
    const key = claimKeyOf(inv);
    if (!key) continue;
    const k = groupKey(inv.tenantId, key);
    groups.set(k, [...(groups.get(k) ?? []), inv]);
  }
  const out: DuplicateGroup<T>[] = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const sorted = [...rows].sort(
      (a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.invoiceId.localeCompare(b.invoiceId),
    );
    out.push({ tenantId: sorted[0].tenantId, schoolId: sorted[0].schoolId, invoiceNumber: sorted[0].invoiceNumber!, invoices: sorted });
  }
  return out.sort((a, b) => `${a.tenantId}${a.schoolId}${a.invoiceNumber}`.localeCompare(`${b.tenantId}${b.schoolId}${b.invoiceNumber}`));
}

/** A previous balance's own ledger entry: the first set, or one of its revisions. */
export function isOpeningEntry(row: { entryType?: string; referenceId?: string }): boolean {
  return row.entryType === 'opening_balance'
    || (row.entryType === 'adjustment' && (row.referenceId ?? '').startsWith('OPENING#'));
}

/** What the backfill fills and the reconciliation check reports. */
export function needsEffectiveDate(row: { entryType?: string; referenceId?: string; effectiveDate?: unknown }): boolean {
  return isOpeningEntry(row) && (typeof row.effectiveDate !== 'string' || row.effectiveDate === '');
}
