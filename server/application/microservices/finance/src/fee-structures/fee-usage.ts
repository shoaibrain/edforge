import type { FeeStructureUsageItem } from '@aibrains/shared-types';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import type { InvoiceEntity, InvoiceLineItemData } from '../common/entities/invoice.entity';
import type { BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import { fromPaisa, round2, toPaisa } from '../common/utils/money';
import { paidShareOfLines } from '../common/utils/invoice-amounts';
import { buildFeeFamilies } from './fee-families';

export type UsageInvoice = Pick<InvoiceEntity, 'status' | 'studentId' | 'grandTotal' | 'amountPaid'> & {
  lineItems: ReadonlyArray<Pick<InvoiceLineItemData, 'feeStructureId' | 'total'>>;
};

interface FamilyTally {
  ids: ReadonlySet<string>;
  current: FeeStructureEntity;
  invoices: number;
  students: Set<string>;
  billed: number;
  paid: number;
  drafts: number;
  draftTotal: number;
  draftsAtOldVersion: number;
}

/** Live before deleted, active before inactive, then the latest version and write. */
function moreCurrent(a: FeeStructureEntity, b: FeeStructureEntity): boolean {
  if (!a.deletedAt !== !b.deletedAt) return !a.deletedAt;
  if (a.isActive !== b.isActive) return a.isActive;
  if ((a.version ?? 1) !== (b.version ?? 1)) return (a.version ?? 1) > (b.version ?? 1);
  return (a.createdAt ?? '') > (b.createdAt ?? '');
}

/**
 * What each fee family of a year's catalog billed, from the year's invoices.
 * Lines priced by an agreement or entered by hand name no fee structure of the
 * catalog and are not counted. `agreements`, when given, are the live ones.
 */
export function summarizeFeeUsage(
  catalog: readonly FeeStructureEntity[],
  invoices: readonly UsageInvoice[],
  agreements?: ReadonlyArray<Pick<BillingAgreementEntity, 'coveredFeeTypes'>>,
): FeeStructureUsageItem[] {
  const families = buildFeeFamilies(catalog, catalog.map((fs) => fs.feeStructureId));
  const byIds = new Map<ReadonlySet<string>, FamilyTally>();
  for (const fs of catalog) {
    const ids = families.get(fs.feeStructureId)!;
    const tally = byIds.get(ids);
    if (!tally) {
      byIds.set(ids, {
        ids, current: fs, invoices: 0, students: new Set(), billed: 0, paid: 0, drafts: 0, draftTotal: 0, draftsAtOldVersion: 0,
      });
    } else if (moreCurrent(fs, tally.current)) {
      tally.current = fs;
    }
  }
  const familyOf = new Map<string, FamilyTally>();
  for (const tally of byIds.values()) for (const id of tally.ids) familyOf.set(id, tally);

  for (const inv of invoices) {
    if (inv.status === 'cancelled') continue;
    const linesByFamily = new Map<FamilyTally, Array<Pick<InvoiceLineItemData, 'feeStructureId' | 'total'>>>();
    for (const line of inv.lineItems ?? []) {
      const family = familyOf.get(line.feeStructureId);
      if (!family) continue;
      linesByFamily.set(family, [...(linesByFamily.get(family) ?? []), line]);
    }
    for (const [family, lines] of linesByFamily) {
      const linesTotal = lines.reduce((sum, line) => sum + toPaisa(line.total), 0);
      if (inv.status === 'draft') {
        family.drafts++;
        family.draftTotal += linesTotal;
        if (lines.some((line) => line.feeStructureId !== family.current.feeStructureId)) family.draftsAtOldVersion++;
      } else {
        family.invoices++;
        family.students.add(inv.studentId);
        family.billed += linesTotal;
        family.paid += paidShareOfLines({ grandTotal: inv.grandTotal ?? 0, amountPaid: inv.amountPaid ?? 0 }, lines);
      }
    }
  }

  return [...byIds.values()]
    .map((family): FeeStructureUsageItem => ({
      familyId: family.current.versionParentId ?? family.current.feeStructureId,
      feeStructureIds: [...family.ids].sort(),
      currentFeeStructureId: family.current.feeStructureId,
      invoices: family.invoices,
      students: family.students.size,
      billed: fromPaisa(family.billed),
      paid: round2(family.paid),
      drafts: family.drafts,
      draftTotal: fromPaisa(family.draftTotal),
      draftsAtOldVersion: family.draftsAtOldVersion,
      ...(agreements
        ? { agreements: agreements.filter((a) => (a.coveredFeeTypes ?? []).includes(family.current.feeType)).length }
        : {}),
      neverBilled: family.invoices === 0 && family.drafts === 0,
    }))
    .sort((a, b) => {
      const nameA = familyOf.get(a.currentFeeStructureId)!.current.name ?? '';
      const nameB = familyOf.get(b.currentFeeStructureId)!.current.name ?? '';
      return nameA.localeCompare(nameB) || (a.familyId < b.familyId ? -1 : a.familyId > b.familyId ? 1 : 0);
    });
}
