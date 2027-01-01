/**
 * Every server paper, printed with long names in English and Nepali, held to
 * the same rules. A new file in `documents/` fails here until it is listed, so
 * a fault fixed on one paper cannot come back on the next.
 */

import * as React from 'react';
import { readdirSync } from 'fs';
import { join } from 'path';
import { AdmitCardPdf } from '../documents/AdmitCardPdf';
import { CertificatePdf } from '../documents/CertificatePdf';
import { ClassListPdf } from '../documents/ClassListPdf';
import { CreditNotePdf } from '../documents/CreditNotePdf';
import { DaySheetPdf } from '../documents/DaySheetPdf';
import { ExamRoutinePdf } from '../documents/ExamRoutinePdf';
import { GradeSheetPdf, TranscriptPdf } from '../documents/GradeSheetPdf';
import { IdCardPdf } from '../documents/IdCardPdf';
import { InvigilationRosterPdf } from '../documents/InvigilationRosterPdf';
import { InvoicePdf } from '../documents/InvoicePdf';
import { ReceiptPdf } from '../documents/ReceiptPdf';
import { SeatPlanPdf } from '../documents/SeatPlanPdf';
import { StatementPdf } from '../documents/StatementPdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { receiptDescriptor } from '../descriptors/receipt';
import { statementDescriptor } from '../descriptors/statement';
import { registerFonts } from '../core/fonts';
import { drawnTexts, overlaps } from './helpers/layout';

const english =
  'Alder Ridge International Residential and Day School for Science, Technology and the Creative Arts, Millbrook';
const nepali = 'एल्डर रिज अन्तर्राष्ट्रिय आवासीय तथा दिवा माध्यमिक विद्यालय';
const person = 'Maximiliana Alexandra Oyelaran-Featherstonehaugh de la Fontaine';
const personNe = 'सुनिता कुमारी भट्टराई';
const settings = {
  defaultLocale: 'en-US' as const,
  defaultCurrency: 'NPR' as const,
  defaultCalendarSystem: 'gregorian' as const,
  defaultTimeZone: 'Asia/Kathmandu',
};

type Lang = 'en' | 'ne';
const branding = { schoolName: english, schoolNameNe: nepali, addressLines: ['14 Ridge Road', 'Millbrook'], phone: '061-000000' };
const template = (lang: Lang): any => ({
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: true, showSignatureLine: true }, dateFormat: 'gregorian', numberFormat: 'western',
  currencyDisplay: 'iso-code', labelLanguages: [lang], signatories: ['principal'],
});

const paper = { serialNumber: 'AR-0001', issuedOn: '2026-06-12', verifyUrl: 'https://example.test/verify/abc', signatoryName: 'Jordan Ellis' };
const student = (lang: Lang) => {
  const name = lang === 'ne' ? personNe : person;
  return { name, studentNumber: 'AR-2026-0042', fatherName: name, motherName: name };
};
const year = { gradeLevel: '10', academicYear: '2026-2027', examName: 'Third Terminal Examination', subjects: [{ name: 'Mathematics', creditHours: 4, grade: 'A', gradePoint: 3.6 }] };
const card = (lang: Lang) => ({ ...student(lang), className: '10 A', rollNumber: '12', verifyUrl: paper.verifyUrl });

const money = (descriptor: { sampleData: any; defaults: any }, lang: Lang) => ({
  data: { ...descriptor.sampleData('GENERIC', 'en-US'), studentName: student(lang).name, currency: 'NPR' },
  template: { ...descriptor.defaults('GENERIC', 'en-US'), labelLanguages: [lang], currencyDisplay: 'iso-code' },
});

interface Paper {
  source: string;
  make: (lang: Lang) => React.ReactElement;
  money?: boolean;
}

const shared = (lang: Lang) => ({ template: template(lang), branding, settings });

const papers: Record<string, Paper> = {
  invoice: { source: 'InvoicePdf', money: true, make: (l) => <InvoicePdf {...money(invoiceDescriptor, l)} branding={branding} settings={settings} /> },
  receipt: { source: 'ReceiptPdf', money: true, make: (l) => <ReceiptPdf {...money(receiptDescriptor, l)} branding={branding} settings={settings} /> },
  statement: { source: 'StatementPdf', money: true, make: (l) => <StatementPdf {...money(statementDescriptor, l)} branding={branding} settings={settings} /> },
  'credit note': { source: 'CreditNotePdf', money: true, make: (l) => <CreditNotePdf data={{ reference: 'CN-0001', date: '2026-06-12', studentName: student(l).name, reason: 'scholarship', amount: 500, remainingAmount: 0, applications: [{ invoiceNumber: 'INV-0001', date: '2026-06-12', amount: 500 }], approvedBy: student(l).name, currency: 'NPR' }} {...shared(l)} /> },
  'day sheet': { source: 'DaySheetPdf', money: true, make: (l) => <DaySheetPdf data={{ date: '2026-06-12', currency: 'NPR', payments: [{ receiptNumber: 'RCP-0001', time: '10:42', studentName: student(l).name, method: 'Cash', isCash: true, takenBy: student(l).name, amount: 500 }] }} {...shared(l)} /> },
  certificate: { source: 'CertificatePdf', make: (l) => <CertificatePdf data={{ ...paper, kind: 'transfer_certificate', student: student(l), gradeLevel: '10', leavingDate: '2026-06-01', leavingReason: 'Family moved', conduct: 'Good' }} {...shared(l)} /> },
  'grade sheet': { source: 'GradeSheetPdf', make: (l) => <GradeSheetPdf data={{ ...paper, ...year, kind: 'grade_sheet', format: 'school', student: student(l) }} {...shared(l)} /> },
  transcript: { source: 'GradeSheetPdf', make: (l) => <TranscriptPdf data={{ ...paper, kind: 'transcript', student: student(l), years: [year, year, year] }} {...shared(l)} /> },
  'ID card': { source: 'IdCardPdf', make: (l) => <IdCardPdf data={{ layout: 'single', cards: [card(l)] }} {...shared(l)} /> },
  'exam card': { source: 'AdmitCardPdf', make: (l) => <AdmitCardPdf data={{ examName: year.examName, cards: [card(l)], papers: [{ subject: 'Mathematics', date: '2026-12-20', startTime: '10:00', endTime: '13:00' }] }} {...shared(l)} /> },
  'class list': { source: 'ClassListPdf', make: (l) => <ClassListPdf data={{ classroomName: 'Grade 10 A', teacherName: student(l).name, printedOn: '2026-06-12', rows: [{ name: student(l).name, studentNumber: 'AR-2026-0042' }] }} {...shared(l)} template={{ ...template(l), columns: { studentId: true, grade: true } }} /> },
  'exam routine': { source: 'ExamRoutinePdf', make: (l) => <ExamRoutinePdf data={{ examName: year.examName, grades: ['8', '9', '10'], rows: [{ date: '2026-12-20', startTime: '10:00', endTime: '13:00', subjects: ['English', 'Science', 'Nepali'] }] }} {...shared(l)} /> },
  'seat plan': { source: 'SeatPlanPdf', make: (l) => <SeatPlanPdf data={{ examName: year.examName, rooms: [{ room: 'Assembly Hall', seats: [{ seat: 1, name: student(l).name, className: '10 A' }] }] }} {...shared(l)} /> },
  'invigilation roster': { source: 'InvigilationRosterPdf', make: (l) => <InvigilationRosterPdf data={{ examName: year.examName, duties: [{ date: '2026-12-20', startTime: '10:00', endTime: '13:00', room: 'Assembly Hall, North Wing', invigilators: [student(l).name] }], load: [{ name: student(l).name, duties: 1 }] }} {...shared(l)} /> },
};

beforeAll(() => registerFonts());

it('lists every paper the package can print', () => {
  const files = readdirSync(join(__dirname, '../documents'))
    .filter((f) => f.endsWith('Pdf.tsx'))
    .map((f) => f.replace('.tsx', ''));
  expect([...new Set(Object.values(papers).map((p) => p.source))].sort()).toEqual(files.sort());
});

describe.each(Object.entries(papers))('the %s', (_name, { make, money: hasMoney }) => {
  it.each(['en', 'ne'] as const)('prints nothing over anything else, and names the school in its language (%s)', async (lang) => {
    const texts = await drawnTexts(make(lang));
    expect(overlaps(texts)).toEqual([]);
    const all = texts.map((t) => t.text).join(' ').replace(/\s+/g, ' ');
    expect(all).toContain(lang === 'ne' ? 'एल्डर' : 'Alder');
    if (lang === 'ne') expect(all).not.toContain('Alder Ridge');
    if (hasMoney) expect(all).toContain('NPR');
  }, 60_000);
});
