/**
 * Pro-rating for a student who joins after the academic year began.
 *
 * Owner rule (2026-11-13, "only the joining period"):
 *   - annual:    billed for the remaining share of the year from the join date;
 *   - quarterly: only the quarter that contains the join date is pro-rated,
 *                later quarters bill in full, a quarter that ended before the
 *                join date is refused;
 *   - monthly:   the join month is pro-rated by the days left in it, later
 *                months bill in full, an earlier month is refused;
 *   - one-time:  always billed in full.
 *
 * Only new admissions and transfers pro-rate. A returning or re-enrolled
 * student, and a row a bulk import created (its entry date is the import day),
 * bill in full. A join date after the year's last day is refused, never billed
 * as 0.
 *
 * Days are counted inclusively: a student who joins on a period's last day is
 * billed for one day of it.
 */

import { Injectable } from '@nestjs/common';
import {
  bsToGregorian,
  getBsMonthDays,
  getBsMonthNames,
  gregorianToBs,
  isBsYearSupported,
  type FeeFrequency,
} from '@aibrains/shared-types';
import { round2, subMoney } from '../utils/money';
import { normaliseBillingPeriod } from '../utils/billing-period';

/** The part of a fee a mid-period joiner is not billed for. */
export interface ProRateDiscount {
  feeStructureId: string;
  amount: number;
  reason: string;
}

export interface ProRateFee {
  feeStructureId: string;
  name?: string;
  amount: number;
  frequency?: FeeFrequency;
  proRateOnMidTermEntry?: boolean;
}

export interface ProRateYear {
  startDate: string;
  endDate: string;
  /** #1515 — the school's terms of the year, in order; needed only for a `term` fee. */
  terms?: ReadonlyArray<ProRateTerm>;
}

export interface ProRateTerm {
  name: string;
  shortName?: string;
  startDate: string;
  endDate: string;
}

/** The student's enrollment for the invoice's academic year. */
export interface ProRateJoin {
  joinDate: string;
  enrollmentType: string | null;
  entrySource?: string | null;
}

/**
 * The period an invoice bills: the one the student joined in (the enrollment
 * invoice), or the operator's billing-period label.
 */
export type ProRatePeriod = { kind: 'joining' } | { kind: 'label'; label: string | undefined };

export type ProRateRefusalReason = 'BEFORE_JOINING' | 'JOIN_OUTSIDE_YEAR' | 'PERIOD_NOT_MAPPED';

export interface ProRateRefusal {
  reason: ProRateRefusalReason;
  feeStructureIds: string[];
  message: string;
}

/** Something the operator should know about the pro-rating that does not stop the invoice. */
export interface ProRateNotice {
  code: 'JOIN_DATE_UNVERIFIED';
  feeStructureIds: string[];
  message: string;
}

export interface ProRatePlan {
  discounts: ProRateDiscount[];
  refusals: ProRateRefusal[];
  notices: ProRateNotice[];
}

/** Enrollment types that pro-rate, in academics' and the webhook's vocabularies. */
export const PRO_RATED_ENROLLMENT_TYPES: ReadonlySet<string> = new Set(['new', 'new_admission', 'transfer']);

/**
 * Entry sources academics writes on an admission or a transfer. Only these
 * vouch for the entry date being the day the student joined: an imported row
 * carries the import day, and a row written before academics recorded the
 * source carries no marker at all, so neither is pro-rated.
 */
export const VERIFIED_ENTRY_SOURCES: ReadonlySet<string> = new Set(['admission', 'transfer']);

interface DateRange {
  start: string;
  end: string;
}

const DAY_MS = 86_400_000;

function dayNumber(isoDate: string): number {
  return Math.floor(Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`) / DAY_MS);
}

function isoOfDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function daysInclusive(range: DateRange): number {
  return dayNumber(range.end) - dayNumber(range.start) + 1;
}

/** The year split into four equal runs of days; the first quarters take any remainder last. */
export function quartersOf(year: ProRateYear): DateRange[] {
  const first = dayNumber(year.startDate);
  const total = dayNumber(year.endDate) - first + 1;
  return [0, 1, 2, 3].map(i => ({
    start: isoOfDay(first + Math.floor((i * total) / 4)),
    end: isoOfDay(first + Math.floor(((i + 1) * total) / 4) - 1),
  }));
}

const AD_MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/**
 * Spellings schools use for the BS months, besides the converter's own names:
 * romanisations, and the everyday Nepali forms ("साउन", "कात्तिक", "पुस")
 * alongside the formal ones.
 */
const BS_MONTH_ALIASES: Record<string, number> = {
  baisakh: 1, baisak: 1, vaishakh: 1, baishak: 1, baishakh: 1, 'बैशाख': 1, 'वैशाख': 1,
  jeth: 2, jyeshtha: 2, jestha: 2, jeshtha: 2, 'जेठ': 2, 'जेष्ठ': 2, 'ज्येष्ठ': 2,
  asar: 3, ashar: 3, asadh: 3, ashad: 3, ashadh: 3, 'असार': 3, 'आषाढ': 3, 'असाढ': 3,
  saun: 4, sawan: 4, shravan: 4, srawan: 4, sharwan: 4, shrawn: 4, shraawan: 4, shrawan: 4, 'साउन': 4, 'श्रावण': 4,
  bhadau: 5, bhadra: 5, bhado: 5, 'भदौ': 5, 'भाद्र': 5,
  asoj: 6, ashoj: 6, aswin: 6, ashwin: 6, 'असोज': 6, 'आश्विन': 6,
  kartik: 7, kartick: 7, kattik: 7, 'कात्तिक': 7, 'कार्तिक': 7,
  mansir: 8, mangsir: 8, marga: 8, mangshir: 8, 'मंसिर': 8, 'मङ्सिर': 8,
  push: 9, paush: 9, pous: 9, poush: 9, 'पुस': 9, 'पौष': 9,
  magh: 10, 'माघ': 10,
  phagun: 11, fagun: 11, phalgun: 11, falgun: 11, 'फागुन': 11, 'फाल्गुन': 11,
  chait: 12, chaitra: 12, chaitr: 12, 'चैत': 12, 'चैत्र': 12,
};

function bsMonthIndex(word: string): number | undefined {
  const names = [...getBsMonthNames('en'), ...getBsMonthNames('ne')].map(n => n.normalize('NFC').toLowerCase());
  const at = names.indexOf(word);
  if (at >= 0) return (at % 12) + 1;
  return BS_MONTH_ALIASES[word];
}

function bsMonthRange(year: number, month: number): DateRange | undefined {
  if (!isBsYearSupported(year)) return undefined;
  return { start: bsToGregorian(year, month, 1), end: bsToGregorian(year, month, getBsMonthDays(year, month)) };
}

function adMonthRange(year: number, month: number): DateRange {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const end = isoOfDay(dayNumber(month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`) - 1);
  return { start, end };
}

function overlaps(a: DateRange, b: DateRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

const ORDINALS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4,
  '1st': 1, '2nd': 2, '3rd': 3, '4th': 4,
  '1': 1, '2': 2, '3': 3, '4': 4,
  i: 1, ii: 2, iii: 3, iv: 4,
};

/**
 * A term or quarter label: "Q1", "T1", "Quarter 2", "Term III", "Term-1",
 * "First Term", "1st Terminal", "Third Quarter", optionally followed by a year
 * ("Q1 2082", "First Term 2082/83") or the months it covers ("Q3 (Jul-Sep)").
 */
function quarterOf(text: string): number | undefined {
  const words = text.replace(/[()[\],]/g, ' ').replace(/-/g, ' ').split(' ').filter(Boolean);
  let index: number | undefined;
  let rest: string[] = [];
  const [w0, w1] = words;
  const q = /^[qt]([1-4])$/.exec(w0 ?? '');
  if (q) {
    index = Number(q[1]);
    rest = words.slice(1);
  } else if ((w0 === 'quarter' || w0 === 'term' || w0 === 'terminal') && w1 && ORDINALS[w1]) {
    index = ORDINALS[w1];
    rest = words.slice(2);
  } else if (w0 && ORDINALS[w0] && (w1 === 'term' || w1 === 'terminal' || w1 === 'quarter')) {
    index = ORDINALS[w0];
    rest = words.slice(2);
  }
  if (!index) return undefined;
  // What may follow: a year ("2082", "2082/83"), or the months covered.
  const allowed = rest.every(w => /^\d{4}(\/\d{2,4})?$/.test(w) || AD_MONTHS.some(m => m.startsWith(w) && w.length >= 3) || !!bsMonthIndex(w));
  return allowed ? index : undefined;
}

export type BilledPeriod =
  | { kind: 'quarter'; index: number; range: DateRange }
  | { kind: 'month'; range: DateRange };

/**
 * The calendar range a billing-period label names, within the academic year:
 * a term ("First Term", "Q2", "Quarter 3") is that quarter of the year; a BS
 * month ("Shrawan 2082", "श्रावण", "Saun") or an AD month ("August 2026",
 * "Aug") is that month, the occurrence inside the year when no year is given.
 * Anything else is undefined.
 */
export function billedPeriodOf(label: string | undefined, year: ProRateYear): BilledPeriod | undefined {
  if (!label) return undefined;
  const text = normaliseBillingPeriod(label);
  if (!text) return undefined;

  const quarter = quarterOf(text);
  if (quarter) return { kind: 'quarter', index: quarter, range: quartersOf(year)[quarter - 1] };

  // "2083-03" / "2026/08": a year from 2070 is a BS year (BS 2070 is AD
  // 2013), an earlier one an AD year.
  const numeric = /^(\d{4})\s*[-/.]\s*(\d{1,2})$/.exec(text);
  if (numeric) {
    const [y, m] = [Number(numeric[1]), Number(numeric[2])];
    if (m < 1 || m > 12) return undefined;
    const range = y >= 2070 ? bsMonthRange(y, m) : adMonthRange(y, m);
    return range && { kind: 'month', range };
  }

  // A month word with an optional year, either side: "Shrawan 2082",
  // "2082 Shrawan", "Shrawan 2082/83", "Shrawan (2082)", "Aug 26".
  const words = text.replace(/[()[\],]/g, ' ').split(' ').filter(Boolean);
  const yearWords = words.filter(w => /^\d{4}(\/\d{2,4})?$/.test(w) || /^\d{2}$/.test(w));
  const monthWords = words.filter(w => !yearWords.includes(w));
  if (monthWords.length !== 1 || yearWords.length > 1) return undefined;
  const [word] = monthWords;
  const yearText = yearWords[0];
  const window: DateRange = { start: year.startDate, end: year.endDate };

  const bs = bsMonthIndex(word);
  if (bs) {
    if (yearText && yearText.length === 2) return undefined;
    const candidates = yearText
      ? [Number(yearText.slice(0, 4))]
      : [gregorianToBs(year.startDate).year, gregorianToBs(year.endDate).year];
    for (const y of candidates) {
      const range = bsMonthRange(y, bs);
      if (range && (yearText || overlaps(range, window))) return { kind: 'month', range };
    }
    return undefined;
  }

  const adWord = AD_MONTHS.findIndex(m => m === word || (word.length >= 3 && m.startsWith(word)));
  if (adWord >= 0) {
    const month = adWord + 1;
    const explicit = yearText ? (yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText.slice(0, 4))) : undefined;
    const candidates = explicit
      ? [explicit]
      : [Number(year.startDate.slice(0, 4)), Number(year.endDate.slice(0, 4))];
    for (const y of candidates) {
      const range = adMonthRange(y, month);
      if (explicit || overlaps(range, window)) return { kind: 'month', range };
    }
  }
  return undefined;
}

/**
 * The month that contains a date, in the calendar the academic year is kept
 * in: a year that starts on the first of a BS month is a BS-calendar year.
 */
/**
 * #1515 — the school term a billing-period label names: the term's own name
 * or short name ("First Terminal", "T1"), an ordinal ("First Term", "Term 2",
 * "Q3" counts terms in order), or a month, which falls in the term holding
 * its first day.
 */
export function termOfLabel(label: string | undefined, terms: ReadonlyArray<ProRateTerm>, year: ProRateYear): DateRange | undefined {
  const text = label ? normaliseBillingPeriod(label) : '';
  if (!text) return undefined;
  const range = (t: ProRateTerm): DateRange => ({ start: t.startDate.slice(0, 10), end: t.endDate.slice(0, 10) });
  const named = terms.find(t => [t.name, t.shortName].some(n => n && normaliseBillingPeriod(n) === text));
  if (named) return range(named);
  const ordinal = quarterOf(text);
  if (ordinal) return terms[ordinal - 1] && range(terms[ordinal - 1]);
  const month = billedPeriodOf(label, year);
  if (month?.kind === 'month') {
    const holding = terms.find(t => t.startDate.slice(0, 10) <= month.range.start && month.range.start <= t.endDate.slice(0, 10));
    return holding && range(holding);
  }
  return undefined;
}

/** The term holding the join date or, when the student joined between terms, the next one. */
function termOfJoining(joinDate: string, terms: ReadonlyArray<ProRateTerm>): DateRange | undefined {
  const holding = terms.find(t => t.startDate.slice(0, 10) <= joinDate && joinDate <= t.endDate.slice(0, 10))
    ?? terms.find(t => t.startDate.slice(0, 10) > joinDate);
  return holding && { start: holding.startDate.slice(0, 10), end: holding.endDate.slice(0, 10) };
}

function monthContaining(date: string, year: ProRateYear): DateRange {
  const startsBs = isBsYearSupported(gregorianToBs(year.startDate).year) && gregorianToBs(year.startDate).day === 1;
  const startsAd = year.startDate.slice(8, 10) === '01';
  if (startsBs && !startsAd) {
    const { year: y, month } = gregorianToBs(date);
    return bsMonthRange(y, month)!;
  }
  return adMonthRange(Number(date.slice(0, 4)), Number(date.slice(5, 7)));
}

/** The billed share of a fee for a joiner within one period, to the paisa, never less than one day. */
function billedShare(amount: number, period: DateRange, joinDate: string): number {
  const total = daysInclusive(period);
  const remaining = dayNumber(period.end) - dayNumber(joinDate) + 1;
  if (total <= 0 || remaining >= total) return amount;
  return round2(Math.max((amount * remaining) / total, amount / total));
}

function joinsMidYear(join: ProRateJoin | null): join is ProRateJoin {
  return !!join && !!join.enrollmentType && PRO_RATED_ENROLLMENT_TYPES.has(join.enrollmentType);
}

function joinVerified(join: ProRateJoin): boolean {
  return !!join.entrySource && VERIFIED_ENTRY_SOURCES.has(join.entrySource);
}

/** Whether the plan needs the student's enrollment at all: some fee is flagged and periodic. */
export function needsProRate(fees: ReadonlyArray<ProRateFee>): boolean {
  return fees.some(f => f.proRateOnMidTermEntry && f.frequency && f.frequency !== 'one_time');
}

/**
 * What each flagged fee is discounted, or why it is refused, for this
 * student's join and the period the invoice bills.
 */
export function planProRate(
  fees: ReadonlyArray<ProRateFee>,
  year: ProRateYear,
  join: ProRateJoin | null,
  period: ProRatePeriod,
): ProRatePlan {
  const plan: ProRatePlan = { discounts: [], refusals: [], notices: [] };
  const flagged = fees.filter(f => f.proRateOnMidTermEntry && f.frequency && f.frequency !== 'one_time');
  if (flagged.length === 0 || !joinsMidYear(join)) return plan;

  const joinDate = join.joinDate.slice(0, 10);
  if (joinDate <= year.startDate) return plan;
  if (!joinVerified(join)) {
    if (join.entrySource !== 'import') {
      plan.notices.push({
        code: 'JOIN_DATE_UNVERIFIED',
        feeStructureIds: flagged.map(f => f.feeStructureId),
        message:
          `The student's enrollment for this year shows an entry date of ${joinDate}, but it was recorded `
          + `before EdForge marked admissions, so it may be an import date. These fees are billed in full; `
          + `apply any pro-rate discount manually if the student really joined then.`,
      });
    }
    return plan;
  }
  if (joinDate > year.endDate) {
    plan.refusals.push({
      reason: 'JOIN_OUTSIDE_YEAR',
      feeStructureIds: flagged.map(f => f.feeStructureId),
      message:
        `The student's enrollment for this academic year starts on ${joinDate}, after the year ends `
        + `(${year.endDate}). Check the enrollment, or bill the year the student is enrolled in.`,
    });
    return plan;
  }

  const labelled = period.kind === 'label' ? billedPeriodOf(period.label, year) : undefined;
  const refuse = (reason: ProRateRefusalReason, fee: ProRateFee, message: string): void => {
    const same = plan.refusals.find(r => r.reason === reason && r.message === message);
    if (same) same.feeStructureIds.push(fee.feeStructureId);
    else plan.refusals.push({ reason, feeStructureIds: [fee.feeStructureId], message });
  };

  for (const fee of flagged) {
    let window: DateRange | undefined;
    let termNote: string | undefined;
    if (fee.frequency === 'annual') {
      window = { start: year.startDate, end: year.endDate };
    } else if (fee.frequency === 'quarterly') {
      const quarters = quartersOf(year);
      if (period.kind === 'joining') window = quarters.find(q => q.start <= joinDate && joinDate <= q.end);
      else if (labelled?.kind === 'quarter') window = labelled.range;
      else if (labelled?.kind === 'month') window = quarters.find(q => q.start <= labelled.range.start && labelled.range.start <= q.end);
    } else if (fee.frequency === 'term') {
      const terms = year.terms ?? [];
      if (terms.length === 0) {
        refuse(
          'PERIOD_NOT_MAPPED',
          fee,
          `A termly fee is pro-rated for the school term it bills, but no terms are set for this academic year. `
            + `Add the year's terms in the school's academic setup, then bill again.`,
        );
        continue;
      }
      window = period.kind === 'joining' ? termOfJoining(joinDate, terms) : termOfLabel(period.label, terms, year);
    } else if (fee.frequency === 'monthly') {
      if (period.kind === 'joining') window = monthContaining(joinDate, year);
      else if (labelled?.kind === 'month') window = labelled.range;
      else if (labelled?.kind === 'quarter') {
        // A monthly fee billed under a term label: in the term the student
        // joined, it is the join month's charge, from the join date; the
        // term's earlier months are before joining and owe nothing.
        const term = labelled.range;
        if (term.start <= joinDate && joinDate <= term.end) {
          const month = monthContaining(joinDate, year);
          window = month;
          termNote = `monthly fee under a term: the join month (${month.start} to ${month.end}) only; `
            + `the term's months before ${joinDate} are not billed`;
        } else {
          window = term;
        }
      }
    }

    if (!window) {
      refuse(
        'PERIOD_NOT_MAPPED',
        fee,
        `The student joined on ${joinDate}, so a ${fee.frequency} fee is pro-rated for the period it bills, `
          + `but the billing period "${period.kind === 'label' ? period.label ?? '' : ''}" is not one EdForge `
          + `can place in the year. Use a term ("First Term") or a month ("Shrawan 2082", "August 2026").`,
      );
      continue;
    }
    if (window.end < joinDate) {
      refuse(
        'BEFORE_JOINING',
        fee,
        `The student joined on ${joinDate}, after this billing period ended (${window.end}). `
          + `Nothing is owed for a period before joining.`,
      );
      continue;
    }
    if (window.start >= joinDate) continue;

    const billed = billedShare(fee.amount, window, joinDate);
    const amount = subMoney(fee.amount, billed);
    if (amount > 0) {
      plan.discounts.push({
        feeStructureId: fee.feeStructureId,
        amount,
        reason: termNote
          ? `Pro-rated: joined ${joinDate}, ${termNote}`
          : `Pro-rated: joined ${joinDate}, billed ${window.start} to ${window.end} from the join date`,
      });
    }
  }
  return plan;
}

@Injectable()
export class ProRateService {
  plan(
    fees: ReadonlyArray<ProRateFee>,
    year: ProRateYear,
    join: ProRateJoin | null,
    period: ProRatePeriod,
  ): ProRatePlan {
    return planProRate(fees, year, join, period);
  }
}

/**
 * The days a billing-period label covers, as "YYYY-MM-DD..YYYY-MM-DD", so the
 * duplicate guard compares periods rather than spellings: "First Terminal",
 * "Term 1" and "T1" are one term, "Shrawan" and "2082-04" one month. With
 * `year.terms` (pass them only for a fee billed per term) a term or ordinal
 * label is that term (never the term holding a month, which would make every
 * month of a term the same period); without them, a quarter of the year.
 * Undefined when the label names no period.
 */
export function periodRangeOf(label: string | undefined, year: ProRateYear): string | undefined {
  const text = label ? normaliseBillingPeriod(label) : '';
  if (!text) return undefined;
  const terms = year.terms ?? [];
  if (terms.length > 0) {
    const named = terms.find(t => [t.name, t.shortName].some(n => n && normaliseBillingPeriod(n) === text));
    const ordinal = named ? undefined : quarterOf(text);
    const term = named ?? (ordinal ? terms[ordinal - 1] : undefined);
    if (term) return `${term.startDate.slice(0, 10)}..${term.endDate.slice(0, 10)}`;
    if (ordinal) return undefined;
  }
  const period = billedPeriodOf(label, year);
  return period && `${period.range.start}..${period.range.end}`;
}
