import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import { billedOnce } from '../common/utils/varying-fees';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { fromPaisa, toPaisa } from '../common/utils/money';
import { billingPeriodKeyOf } from '../common/utils/billing-period';
import { buildFeeFamilies } from './fee-families';
import { feeStructureIdentityKey, normalizeFeeName } from './fee-structure-identity';

export type DuplicateInvoice = Pick<
  InvoiceEntity,
  'invoiceId' | 'invoiceNumber' | 'status' | 'studentId' | 'studentName' | 'billingPeriod' | 'billingPeriodKey'
> & { lineItems: ReadonlyArray<{ feeStructureId: string; total: number }> };

export interface PossibleDuplicate {
  studentId: string;
  studentName: string;
  familyId: string;
  feeName: string;
  reason: 'same_period' | 'one_time_repeat';
  billingPeriod?: string;
  invoiceIds: string[];
  invoiceNumbers: string[];
  amount: number;
}

const COUNTED = new Set(['issued', 'partially_paid', 'paid', 'overdue']);

/**
 * A child billed twice for one fee family: the same period twice for a
 * recurring fee, or any second invoice for a one-time or annual fee. Copies
 * and versions are one family. Drafts and cancelled invoices do not count.
 */
export function findPossibleDuplicates(
  catalog: readonly FeeStructureEntity[],
  invoices: readonly DuplicateInvoice[],
): PossibleDuplicate[] {
  const families = buildFeeFamilies(catalog, catalog.map((fs) => fs.feeStructureId));
  const byId = new Map(catalog.map((fs) => [fs.feeStructureId, fs]));
  const rootOf = (id: string): string => [...(families.get(id) ?? [id])].sort()[0];
  const infoOf = new Map<string, { name: string; once: boolean }>();
  for (const fs of catalog) {
    const root = rootOf(fs.feeStructureId);
    const once = billedOnce(fs);
    const known = infoOf.get(root);
    if (!known || (!fs.deletedAt && fs.isActive)) infoOf.set(root, { name: fs.name, once });
  }

  const groups = new Map<string, { inv: DuplicateInvoice[]; paisa: number; root: string; period?: string }>();
  for (const inv of invoices) {
    if (!COUNTED.has(inv.status)) continue;
    const seen = new Set<string>();
    for (const line of inv.lineItems ?? []) {
      if (!byId.has(line.feeStructureId)) continue;
      const root = rootOf(line.feeStructureId);
      const info = infoOf.get(root)!;
      const period = billingPeriodKeyOf(inv);
      if (!info.once && !period) continue;
      const key = `${inv.studentId}|${root}|${info.once ? '' : period}`;
      const group = groups.get(key) ?? { inv: [], paisa: 0, root, period: info.once ? undefined : inv.billingPeriod };
      group.paisa += toPaisa(line.total);
      if (!seen.has(key)) {
        group.inv.push(inv);
        seen.add(key);
      }
      groups.set(key, group);
    }
  }

  return [...groups.values()]
    .filter((g) => g.inv.length > 1)
    .map((g): PossibleDuplicate => {
      const info = infoOf.get(g.root)!;
      return {
        studentId: g.inv[0].studentId,
        studentName: g.inv[0].studentName,
        familyId: g.root,
        feeName: info.name,
        reason: info.once ? 'one_time_repeat' : 'same_period',
        ...(g.period ? { billingPeriod: g.period } : {}),
        invoiceIds: g.inv.map((i) => i.invoiceId),
        invoiceNumbers: g.inv.map((i) => i.invoiceNumber),
        amount: fromPaisa(g.paisa),
      };
    })
    .sort((a, b) => a.studentName.localeCompare(b.studentName) || a.feeName.localeCompare(b.feeName));
}

export interface FeeCleanupReport {
  sameNameCopies: Array<{ name: string; feeStructureIds: string[] }>;
  testRecords: Array<{ feeStructureId: string; name: string }>;
  gradesWithoutTuition: string[];
}

const TEST_NAME = /\b(test|testing|dummy|sample|demo|asdf|xxx|lorem)\b/i;

/** The identity key without dates: the same fee typed again with another effective date. */
function copyKey(fs: FeeStructureEntity): string {
  return feeStructureIdentityKey({ ...fs, effectiveFrom: undefined, effectiveTo: undefined });
}

/**
 * What to clean in a year's fee catalog: live fees that are copies of each
 * other apart from their dates, fees named like test data, and the school's
 * grades no live tuition fee covers (a tuition fee with no grade covers all).
 */
export function feeCleanupReport(catalog: readonly FeeStructureEntity[], schoolGrades: readonly string[]): FeeCleanupReport {
  const live = catalog.filter((fs) => fs.isActive && !fs.deletedAt);
  const copies = new Map<string, FeeStructureEntity[]>();
  for (const fs of live) copies.set(copyKey(fs), [...(copies.get(copyKey(fs)) ?? []), fs]);
  const tuition = live.filter((fs) => fs.feeType === 'tuition');
  const coversAll = tuition.some((fs) => !fs.gradeLevels?.length);
  const covered = new Set(tuition.flatMap((fs) => fs.gradeLevels ?? []));
  return {
    sameNameCopies: [...copies.values()]
      .filter((group) => group.length > 1)
      .map((group) => ({ name: normalizeFeeName(group[0].name), feeStructureIds: group.map((fs) => fs.feeStructureId).sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    testRecords: live
      .filter((fs) => TEST_NAME.test(fs.name))
      .map((fs) => ({ feeStructureId: fs.feeStructureId, name: fs.name })),
    gradesWithoutTuition: coversAll ? [] : schoolGrades.filter((g) => !covered.has(g)),
  };
}
