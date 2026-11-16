/**
 * FIN-AG.3 — family financial agreement checks, from stored rows.
 *
 * Pure: no AWS SDK, no I/O. scripts/operations/finance-agreements-report.ts
 * and the scheduled reconciliation (./lambda/) load the rows and shape them
 * with agreementRowsByTenant(); reconcile() runs these when it is given
 * agreement rows.
 *
 *   AGREEMENT_DATE_OUT_OF_RANGE   an active or draft agreement whose dates
 *                                 break a FIN-AG.1 rule that needs no clock
 *                                 (not a supported date, from >= to, over
 *                                 400 days). The pilot's BS-typed dates.
 *   AGREEMENT_NEVER_PRICED        an active agreement that no live invoice
 *                                 of its version chain carries
 *   CATALOG_LINE_UNDER_AGREEMENT  a posted invoice for a covered student
 *                                 carries a catalog-priced line for a
 *                                 covered fee type, dated inside the window
 *                                 of an agreement that is active or has
 *                                 priced a live invoice for that student
 *                                 (S4 cancel-then-rebill, S6 draft issued
 *                                 after activation). A window stored with a
 *                                 year past 2050 is also read as BS, so the
 *                                 pilot's pre-repair rows are measurable.
 *                                 One finding per (invoice, chain)
 *   AGREEMENT_LOCK_ORPHANED       an activation lock whose holder is not a
 *                                 live active agreement naming the student
 *
 * None of these changes a balance: the books are the other checks' job.
 */
import { agreementDateRefusal, bsToGregorian, getBsMonthDays } from '@aibrains/shared-types';

export const AGREEMENT_CHECKS = [
  'AGREEMENT_DATE_OUT_OF_RANGE',
  'AGREEMENT_NEVER_PRICED',
  'CATALOG_LINE_UNDER_AGREEMENT',
  'AGREEMENT_LOCK_ORPHANED',
] as const;

export type AgreementCheck = (typeof AGREEMENT_CHECKS)[number];

export interface AgreementRow {
  tenantId: string;
  schoolId: string;
  agreementId: string;
  versionParentId?: string;
  status: string;
  studentIds: string[];
  coveredFeeTypes: string[];
  effectiveFrom: string;
  effectiveTo: string;
}

export interface AgreementLockRow {
  tenantId: string;
  schoolId: string;
  studentId: string;
  agreementId: string;
}

export interface AgreementInvoiceRow {
  tenantId: string;
  schoolId: string;
  invoiceId: string;
  studentId: string;
  status: string;
  issuedDate?: string;
  dueDate?: string;
  createdAt?: string;
  agreementId?: string;
  agreementChainId?: string;
  lineItems?: Array<{
    feeStructureId?: string;
    feeType?: string;
    agreementId?: string;
    isCustom?: boolean;
  }>;
}

export interface AgreementRows {
  agreements: AgreementRow[];
  locks: AgreementLockRow[];
  invoices: AgreementInvoiceRow[];
  /** feeStructureId → feeType, for lines written before lines carried their fee type. */
  feeTypes: Map<string, string>;
}

export interface AgreementFinding {
  check: AgreementCheck;
  tenantId: string;
  schoolId: string;
  agreementId?: string;
  studentId?: string;
  invoiceId?: string;
  expected: number;
  actual: number;
  detail: string;
}

/** One AgreementRows per tenant, from stored AGREEMENT, AGREEMENT_ACTIVE_LOCK, INVOICE and FEE_STRUCTURE rows; other entity types are ignored. */
export function agreementRowsByTenant(items: Record<string, any>[]): Map<string, AgreementRows> {
  const byTenant = new Map<string, AgreementRows>();
  const rowsFor = (tenantId: string) => {
    let rows = byTenant.get(tenantId);
    if (!rows) {
      rows = { agreements: [], locks: [], invoices: [], feeTypes: new Map() };
      byTenant.set(tenantId, rows);
    }
    return rows;
  };
  for (const item of items) {
    if (item.entityType === 'AGREEMENT') rowsFor(item.tenantId).agreements.push(item as AgreementRow);
    else if (item.entityType === 'AGREEMENT_ACTIVE_LOCK') rowsFor(item.tenantId).locks.push(item as AgreementLockRow);
    else if (item.entityType === 'INVOICE') rowsFor(item.tenantId).invoices.push(item as AgreementInvoiceRow);
    else if (item.entityType === 'FEE_STRUCTURE' && item.feeStructureId && item.feeType) rowsFor(item.tenantId).feeTypes.set(item.feeStructureId, item.feeType);
  }
  return byTenant;
}

const DEAD = new Set(['cancelled', 'written_off']);
const POSTED = new Set(['issued', 'partially_paid', 'overdue', 'paid']);
const BS_YEAR_THRESHOLD = 2050;

const chainOf = (a: { agreementId: string; versionParentId?: string }) => a.versionParentId || a.agreementId;

/** The stored window read as BS, when its year says it was typed in BS. */
export function bsReadWindow(a: { effectiveFrom: string; effectiveTo: string }): { from: string; to: string } | undefined {
  const asAd = (date: string): string | undefined => {
    const [y, m, d] = date.split('-').map(Number);
    if (!(y > BS_YEAR_THRESHOLD) || !(m >= 1 && m <= 12) || !(d >= 1)) return undefined;
    try {
      return bsToGregorian(y, m, Math.min(d, getBsMonthDays(y, m)));
    } catch {
      return undefined;
    }
  };
  const from = asAd(a.effectiveFrom);
  const to = asAd(a.effectiveTo);
  return from && to && from <= to ? { from, to } : undefined;
}

function invoiceDate(inv: AgreementInvoiceRow): string | undefined {
  return inv.issuedDate || inv.dueDate || inv.createdAt?.slice(0, 10);
}

export function checkAgreements(rows: AgreementRows): AgreementFinding[] {
  const out: AgreementFinding[] = [];
  const liveInvoices = rows.invoices.filter((i) => !DEAD.has(i.status));
  const pricedChains = new Set<string>();
  const pricedByChainStudent = new Set<string>();
  for (const inv of liveInvoices) {
    const chain = inv.agreementChainId || inv.agreementId;
    if (!chain) continue;
    pricedChains.add(chain);
    pricedByChainStudent.add(`${chain}#${inv.studentId}`);
  }

  for (const a of rows.agreements) {
    if (a.status !== 'active' && a.status !== 'draft') continue;
    const refusal = agreementDateRefusal({ effectiveFrom: a.effectiveFrom, effectiveTo: a.effectiveTo });
    if (refusal) {
      out.push({
        check: 'AGREEMENT_DATE_OUT_OF_RANGE',
        tenantId: a.tenantId,
        schoolId: a.schoolId,
        agreementId: a.agreementId,
        expected: 0,
        actual: 1,
        detail: `${a.status} agreement dated ${a.effectiveFrom}..${a.effectiveTo}: ${refusal.code}`,
      });
    }
  }

  for (const a of rows.agreements) {
    if (a.status !== 'active' || pricedChains.has(chainOf(a))) continue;
    out.push({
      check: 'AGREEMENT_NEVER_PRICED',
      tenantId: a.tenantId,
      schoolId: a.schoolId,
      agreementId: a.agreementId,
      expected: 1,
      actual: 0,
      detail: `active agreement ${a.effectiveFrom}..${a.effectiveTo} for ${a.studentIds.length} student(s) has priced no live invoice`,
    });
  }

  const seen = new Set<string>();
  for (const a of rows.agreements) {
    const chain = chainOf(a);
    const windows = [{ from: a.effectiveFrom, to: a.effectiveTo, label: 'as stored' }];
    const bs = bsReadWindow(a);
    if (bs) windows.push({ ...bs, label: 'read as BS' });
    const covered = new Set(a.coveredFeeTypes);
    const members = new Set(a.studentIds);
    for (const inv of rows.invoices) {
      if (inv.schoolId !== a.schoolId || !members.has(inv.studentId) || !POSTED.has(inv.status)) continue;
      if (a.status !== 'active' && !pricedByChainStudent.has(`${chain}#${inv.studentId}`)) continue;
      const key = `${inv.invoiceId}#${chain}`;
      if (seen.has(key)) continue;
      const date = invoiceDate(inv);
      const window = date ? windows.find((w) => w.from <= date && date <= w.to) : undefined;
      if (!window) continue;
      const lines = (inv.lineItems ?? []).filter((li) => {
        if (li.isCustom || li.agreementId) return false;
        const feeType = li.feeType ?? (li.feeStructureId ? rows.feeTypes.get(li.feeStructureId) : undefined);
        return feeType !== undefined && covered.has(feeType);
      });
      if (lines.length === 0) continue;
      seen.add(key);
      out.push({
        check: 'CATALOG_LINE_UNDER_AGREEMENT',
        tenantId: inv.tenantId,
        schoolId: inv.schoolId,
        agreementId: a.agreementId,
        studentId: inv.studentId,
        invoiceId: inv.invoiceId,
        expected: 0,
        actual: lines.length,
        detail:
          `${inv.status} invoice dated ${date} has ${lines.length} catalog line(s) for a covered fee type ` +
          `inside the ${a.status} agreement's window (${window.label} ${window.from}..${window.to})`,
      });
    }
  }

  const byId = new Map(rows.agreements.map((a) => [`${a.schoolId}#${a.agreementId}`, a]));
  for (const lock of rows.locks) {
    const holder = byId.get(`${lock.schoolId}#${lock.agreementId}`);
    if (holder && holder.status === 'active' && holder.studentIds.includes(lock.studentId)) continue;
    out.push({
      check: 'AGREEMENT_LOCK_ORPHANED',
      tenantId: lock.tenantId,
      schoolId: lock.schoolId,
      agreementId: lock.agreementId,
      studentId: lock.studentId,
      expected: 0,
      actual: 1,
      detail: holder
        ? `the lock's agreement is ${holder.status}${holder.studentIds.includes(lock.studentId) ? '' : ' and does not name the student'}`
        : "the lock's agreement does not exist",
    });
  }

  return out;
}
