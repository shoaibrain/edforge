import type { AgreementStandard, AgreementStatus, AgreementsSummary } from '@aibrains/shared-types';
import type { BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import { addMoney, fromPaisa, round2, toPaisa } from '../common/utils/money';
import { addDays, daysBetween } from '../common/utils/school-days';
import { partitionFeesForStudent } from '../fee-structures/fee-applicability';
import { feeFamilyOf, type FeeFamilies } from '../fee-structures/fee-families';
import { calendarMonthOf, type CalendarSystem } from '../invoices/invoice-totals';
import type { FeeEnrollmentType } from '@aibrains/shared-types';

/** Each student's agreed amount under the terms: their allocation, or the sum of their lines. */
export function agreedByStudent(terms: BillingAgreementEntity['terms'] | undefined): Map<string, number> {
  const out = new Map<string, number>();
  if (!terms) return out;
  if (terms.agreementType === 'fixed_total') {
    for (const e of terms.allocation) out.set(e.studentId, (out.get(e.studentId) ?? 0) + e.amount);
  } else {
    for (const l of terms.lines) out.set(l.studentId, (out.get(l.studentId) ?? 0) + l.amount);
  }
  return out;
}

/** The school months a date range touches, in the school's calendar. */
export function schoolMonthsTouched(from: string, to: string, calendarSystem: CalendarSystem, billed?: ReadonlySet<number>): number {
  let count = 0;
  let day = from;
  while (day <= to && count < 400) {
    const month = calendarMonthOf(day, calendarSystem);
    if (!month) return count;
    if (!billed || billed.has(Number(month.month.slice(5)))) count++;
    day = addDays(month.endDate, 1);
  }
  return count;
}

export interface StandardInput {
  studentIds: readonly string[];
  coveredFeeTypes: readonly string[];
  effectiveFrom: string;
  effectiveTo: string;
  terms?: BillingAgreementEntity['terms'];
  /** Live fees of the years the term touches. */
  fees: readonly FeeStructureEntity[];
  families: FeeFamilies;
  students: ReadonlyMap<string, { gradeLevel?: string; enrollmentType?: FeeEnrollmentType | null }>;
  /** Per student, the fee structure ids on non-cancelled invoices of the year (one-time and annual fees billed already). */
  billedFeeIds?: ReadonlyMap<string, ReadonlySet<string>>;
  calendarSystem: CalendarSystem;
  /** The months the school bills monthly fees; absent means every month. */
  billedMonths?: ReadonlySet<number>;
  /** #1515 — the school's terms of the years the agreement touches; required when a covered fee is termly. */
  schoolTerms?: ReadonlyArray<{ startDate: string; endDate: string }>;
}

/**
 * What the standard fees of the covered types come to for each child over the
 * term. Opt-in fees and taxed fees are left out; a one-time or annual fee the
 * child was already billed this year is left out.
 */
/** #1515 — how many of the school's terms the window touches; a termly fee is billed once for each. */
function termsTouched(from: string, to: string, terms: StandardInput['schoolTerms']): number {
  if (!terms) throw new Error('a termly fee needs the school\'s terms');
  return terms.filter((t) => t.startDate.slice(0, 10) <= to && t.endDate.slice(0, 10) >= from).length;
}

export function computeStandard(input: StandardInput): AgreementStandard {
  const covered = new Set(input.coveredFeeTypes);
  const candidates = input.fees.filter((fee) =>
    covered.has(fee.feeType) && !fee.amountVaries && !fee.deletedAt && fee.isActive && !fee.isOverride
    && !(fee.taxRate > 0) && (fee.taxType ?? 'none') === 'none'
    && fee.effectiveFrom.slice(0, 10) <= input.effectiveTo
    && (!fee.effectiveTo || fee.effectiveTo.slice(0, 10) >= input.effectiveFrom));
  const agreed = agreedByStudent(input.terms);

  const students = input.studentIds.map((studentId) => {
    const ctx = input.students.get(studentId) ?? {};
    const { applicable } = partitionFeesForStudent([...candidates], {
      gradeLevel: ctx.gradeLevel,
      enrollmentType: ctx.enrollmentType ?? null,
    });
    const billed = input.billedFeeIds?.get(studentId);
    const lines = applicable.flatMap((fee) => {
      const once = fee.frequency === 'one_time' || fee.frequency === 'annual';
      if (once && billed && [...feeFamilyOf(fee.feeStructureId, input.families)].some((id) => billed.has(id))) return [];
      const from = fee.effectiveFrom.slice(0, 10) > input.effectiveFrom ? fee.effectiveFrom.slice(0, 10) : input.effectiveFrom;
      const to = fee.effectiveTo && fee.effectiveTo.slice(0, 10) < input.effectiveTo ? fee.effectiveTo.slice(0, 10) : input.effectiveTo;
      const months = schoolMonthsTouched(from, to, input.calendarSystem);
      const cycles = once ? 1
        : fee.frequency === 'term' ? termsTouched(from, to, input.schoolTerms)
          : fee.frequency === 'quarterly' ? Math.ceil(months / 3)
            : input.billedMonths ? schoolMonthsTouched(from, to, input.calendarSystem, input.billedMonths) : months;
      return cycles > 0 ? [{
        feeType: fee.feeType,
        feeStructureId: fee.feeStructureId,
        rate: fee.amount,
        frequency: fee.frequency,
        cycles,
        amount: fromPaisa(toPaisa(fee.amount) * cycles),
      }] : [];
    });
    return { studentId, total: fromPaisa(lines.reduce((n, l) => n + toPaisa(l.amount), 0)), lines };
  });

  const total = fromPaisa(students.reduce((n, s) => n + toPaisa(s.total), 0));
  const agreedTotal = round2([...input.studentIds].reduce((n, id) => n + (agreed.get(id) ?? 0), 0));
  const off = round2(total - agreedTotal);
  return { total, agreed: agreedTotal, off, offPercent: total > 0 ? Math.round((off / total) * 100) : 0, students };
}

export interface SummaryRow {
  entity: BillingAgreementEntity;
  /** The status as presented today: an active agreement past its end is `expired`. */
  status: AgreementStatus;
  billed: number;
  collected: number;
  outstanding: number;
  /** Outstanding on overdue invoices. */
  arrears: number;
  lateInvoices: number;
  byMonth: ReadonlyMap<string, { billed: number; collected: number }>;
  standardOff?: number;
  studentsLeft: number;
}

/** The school-wide agreements band: money in force, what to act on, and the month strip. */
export function summarizeAgreementRows(rows: readonly SummaryRow[], today: string): Omit<AgreementsSummary, 'partial'> {
  const inForce = rows.filter((r) => r.status === 'active' && r.entity.effectiveFrom <= today);
  const students = new Set(inForce.flatMap((r) => r.entity.studentIds ?? []));
  const families = new Set(inForce.flatMap((r) => (r.entity.familyId ? [r.entity.familyId] : [])));
  const money = { agreed: 0, billed: 0, collected: 0, outstanding: 0 };
  const months = new Map<string, { billed: number; collected: number }>();
  const arrears: AgreementsSummary['arrears']['agreements'] = [];
  const below: AgreementsSummary['belowStandard']['agreements'] = [];
  for (const r of inForce) {
    const agreed = [...agreedByStudent(r.entity.terms).values()].reduce((n, v) => addMoney(n, v), 0);
    money.agreed = addMoney(money.agreed, agreed);
    money.billed = addMoney(money.billed, r.billed);
    money.collected = addMoney(money.collected, r.collected);
    money.outstanding = addMoney(money.outstanding, r.outstanding);
    for (const [month, v] of r.byMonth) {
      const m = months.get(month) ?? { billed: 0, collected: 0 };
      m.billed = addMoney(m.billed, v.billed);
      m.collected = addMoney(m.collected, v.collected);
      months.set(month, m);
    }
    if (r.arrears > 0) arrears.push({ agreementId: r.entity.agreementId, title: r.entity.title, amount: r.arrears });
    if ((r.standardOff ?? 0) > 0) below.push({ agreementId: r.entity.agreementId, title: r.entity.title, amount: r.standardOff! });
  }
  const sum = (list: Array<{ amount: number }>) => list.reduce((n, a) => addMoney(n, a.amount), 0);
  return {
    asOf: today,
    inForce: { agreements: inForce.length, students: students.size, families: families.size },
    money: { ...money, notYetBilled: round2(Math.max(0, money.agreed - money.billed)) },
    counts: {
      draft: rows.filter((r) => r.status === 'draft').length,
      behind: inForce.filter((r) => r.lateInvoices > 0).length,
      notBilledYet: inForce.filter((r) => r.billed === 0).length,
      endingIn30Days: inForce.filter((r) => daysBetween(today, r.entity.effectiveTo) <= 30).length,
      studentLeftSchool: inForce.filter((r) => r.studentsLeft > 0).length,
      ended: rows.filter((r) => r.status === 'cancelled' || r.status === 'superseded' || r.status === 'expired').length,
    },
    byMonth: [...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, v]) => ({ month, ...v })),
    arrears: { total: sum(arrears), agreements: arrears.sort((a, b) => b.amount - a.amount) },
    belowStandard: { total: sum(below), agreements: below.sort((a, b) => b.amount - a.amount) },
  };
}

export type AgreementListSort = 'owed' | 'endDate' | 'concession' | 'newest';
export type AgreementStanding = 'behind' | 'notBilledYet' | 'ending';

export interface ListRowFacts {
  entity: BillingAgreementEntity;
  status: AgreementStatus;
  outstanding: number;
  lateInvoices: number;
  billed: number;
  off: number;
  grades: ReadonlySet<string>;
}

export function matchesAgreementStanding(
  r: ListRowFacts,
  standing: AgreementStanding | undefined,
  today: string,
  endingDays: number,
): boolean {
  if (!standing) return true;
  const inForce = r.status === 'active' && r.entity.effectiveFrom <= today;
  if (!inForce) return false;
  if (standing === 'behind') return r.lateInvoices > 0;
  if (standing === 'notBilledYet') return r.billed === 0;
  return daysBetween(today, r.entity.effectiveTo) <= endingDays;
}

/** Highest first for `owed` and `concession`, soonest for `endDate`, latest for `newest`; ties by id so a cursor is stable. */
export function sortAgreementRows<T extends ListRowFacts>(rows: readonly T[], sort: AgreementListSort): T[] {
  const key = (r: T): number | string =>
    sort === 'owed' ? r.outstanding : sort === 'concession' ? r.off : sort === 'endDate' ? r.entity.effectiveTo : r.entity.createdAt ?? '';
  const ascending = sort === 'endDate';
  return [...rows].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka !== kb) return (ka < kb ? -1 : 1) * (ascending ? 1 : -1);
    return a.entity.agreementId < b.entity.agreementId ? -1 : 1;
  });
}
