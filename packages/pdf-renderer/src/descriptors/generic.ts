/**
 * Template defaults for every document type, including the ones that have
 * no registered descriptor yet (certificates, ID cards, admit cards, grade
 * sheets): the letterhead the school already has, its typeface, the
 * archetype's dates and languages, the principal signing, the seal shown
 * where a paper is official, and the numbering prefix the school starts
 * from. A school changes any of it by saving its own template.
 */

import { getDescriptor, hasDescriptor } from './registry';
import type { Archetype, DocType, PdfNumbering, PdfTemplateConfig } from './types';

/** The prefix a school's numbering starts from, per document type. */
export const DEFAULT_NUMBERING_PREFIX: Partial<Record<DocType, string>> = {
  TRANSFER_CERTIFICATE: 'TC',
  CHARACTER_CERTIFICATE: 'CC',
  BONAFIDE_CERTIFICATE: 'BC',
  TRANSCRIPT: 'TR',
  SEE_GRADE_SHEET: 'GS',
  NEB_GRADE_SHEET: 'GS',
  REPORT_CARD: 'RC',
  MARK_LIST: 'ML',
};

const OFFICIAL: ReadonlySet<DocType> = new Set<DocType>([
  'TRANSFER_CERTIFICATE',
  'CHARACTER_CERTIFICATE',
  'BONAFIDE_CERTIFICATE',
  'TRANSCRIPT',
  'SEE_GRADE_SHEET',
  'NEB_GRADE_SHEET',
  'REPORT_CARD',
  'MARK_LIST',
  'ADMIT_CARD',
  'HALL_TICKET',
]);

/** Defaults for a document type with no descriptor. */
export function genericTemplateDefaults(docType: DocType, archetype: Archetype): PdfTemplateConfig {
  const isPabson = archetype === 'PABSON';
  const prefix = DEFAULT_NUMBERING_PREFIX[docType];
  const official = OFFICIAL.has(docType);
  return {
    pageSize: 'A4',
    orientation: docType === 'SEAT_PLAN' || docType === 'INVIGILATION_ROSTER' || docType === 'EXAM_ROUTINE' ? 'landscape' : 'portrait',
    margins: { top: 15, right: 15, bottom: 15, left: 15 },
    header: { showLogo: true, showSchoolName: true, showSchoolAddress: true, showContact: true },
    footer: { showPageNumbers: !official },
    dateFormat: isPabson ? 'dual' : 'gregorian',
    numberFormat: isPabson ? 'south-asian' : 'western',
    currencyDisplay: 'iso-code',
    labelLanguages: ['en'],
    ...(official ? { signatories: ['principal'], showSeal: true } : {}),
    ...(prefix ? { numbering: { prefix, includeYear: true, digits: 4 } satisfies PdfNumbering } : {}),
  };
}

/** The defaults a school starts from: the descriptor's when there is one, else the generic set. */
export function templateDefaultsFor(docType: DocType, archetype: Archetype, locale: string): PdfTemplateConfig {
  return hasDescriptor(docType) ? getDescriptor(docType).defaults(archetype, locale) : genericTemplateDefaults(docType, archetype);
}

/** A serial in the template's numbering: `TC-2083-0001`, or `TC-0001` without the year. */
export function formatSerial(numbering: PdfNumbering, year: number, n: number): string {
  const running = String(n).padStart(numbering.digits, '0');
  return numbering.includeYear ? `${numbering.prefix}-${year}-${running}` : `${numbering.prefix}-${running}`;
}
