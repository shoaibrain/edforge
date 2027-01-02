/**
 * A paper that runs onto a second page takes something worth reading with it.
 * Each case is tried across a range of lengths, so the break falls everywhere.
 */

import * as React from 'react';
import { InvoicePdf } from '../documents/InvoicePdf';
import { ReceiptPdf } from '../documents/ReceiptPdf';
import { CertificatePdf } from '../documents/CertificatePdf';
import { GradeSheetPdf } from '../documents/GradeSheetPdf';
import { InvigilationRosterPdf } from '../documents/InvigilationRosterPdf';
import { invoiceDescriptor } from '../descriptors/invoice';
import { receiptDescriptor } from '../descriptors/receipt';
import { registerFonts } from '../core/fonts';
import { drawnTexts, overlaps, type DrawnText } from './helpers/layout';

const school =
  'Alder Ridge International Residential and Day School for Science, Technology and the Creative Arts, Millbrook';
const branding = { schoolName: school, addressLines: ['14 Ridge Road', 'Millbrook, NY'] };
const settings = {
  defaultLocale: 'en-US' as const,
  defaultCurrency: 'USD' as const,
  defaultCalendarSystem: 'gregorian' as const,
  defaultTimeZone: 'America/New_York',
};
const template: any = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: false },
  footer: { showPageNumbers: false }, dateFormat: 'gregorian', numberFormat: 'western',
  currencyDisplay: 'iso-code', labelLanguages: ['en'], signatories: ['principal'],
};

beforeAll(() => registerFonts());

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const onPage = (texts: DrawnText[], page: number) => texts.filter((t) => t.page === page).map((t) => t.text);
const pageOf = (texts: DrawnText[], match: RegExp) => texts.find((t) => match.test(t.text))?.page;
const lines = <T extends { description: string }>(one: T, n: number) =>
  range(1, n).map((i) => ({ ...one, description: `Fee line ${i}` }));

it('keeps the signature on an invoice with what comes before it', async () => {
  for (const n of range(1, 24)) {
    const data = invoiceDescriptor.sampleData('GENERIC', 'en-US');
    const texts = await drawnTexts(
      <InvoicePdf
        data={{ ...data, lineItems: lines(data.lineItems[0], n) }}
        template={{ ...invoiceDescriptor.defaults('GENERIC', 'en-US') }}
        branding={branding}
        settings={settings}
      />,
    );
    const caption = texts.filter((t) => t.text.startsWith('Alder Ridge')).pop()!;
    expect({ n, notes: pageOf(texts, /^Please pay/) }).toEqual({ n, notes: caption.page });
  }
}, 120_000);

it('keeps the thank-you on a receipt with what comes before it', async () => {
  for (const n of range(1, 24)) {
    const data = receiptDescriptor.sampleData('GENERIC', 'en-US');
    const texts = await drawnTexts(
      <ReceiptPdf
        data={{ ...data, lineItems: lines(data.lineItems[0], n) }}
        template={{ ...receiptDescriptor.defaults('GENERIC', 'en-US') }}
        branding={branding}
        settings={settings}
      />,
    );
    expect({ n, notes: pageOf(texts, /^Please keep/) }).toEqual({ n, notes: pageOf(texts, /^Thank you/) });
  }
}, 120_000);

it('keeps the check code on a certificate with the statement and signature', async () => {
  for (const n of range(1, 30)) {
    const texts = await drawnTexts(
      <CertificatePdf
        data={{
          kind: 'bonafide_certificate', serialNumber: 'BC-0001', issuedOn: '2026-06-12',
          student: { name: 'Maya Chen' }, gradeLevel: '10', statement: 'This is to certify the above.',
          remarks: 'Attended every term. '.repeat(n * 6), verifyUrl: 'https://example.test/verify/abc',
          signatoryName: 'Jordan Ellis',
        }}
        template={template}
        branding={branding}
        settings={settings}
      />,
    );
    const code = pageOf(texts, /verify/i);
    expect({ n, statement: pageOf(texts, /^This is to certify/), signature: pageOf(texts, /^Jordan Ellis/) }).toEqual({
      n, statement: code, signature: code,
    });
  }
}, 120_000);

it('names the student and page on every later page of a grade sheet', async () => {
  let longest = 0;
  for (const n of range(8, 40)) {
    const texts = await drawnTexts(
      <GradeSheetPdf
        data={{
          kind: 'grade_sheet', format: 'school', serialNumber: 'GS-0001', issuedOn: '2026-06-12', gradeLevel: '10',
          academicYear: '2025-2026', examName: 'Final', student: { name: 'Maya Chen' }, signatoryName: 'Jordan Ellis',
          statement: 'Issued from the examination records.', verifyUrl: 'https://example.test/verify/abc',
          subjects: range(1, n).map((i) => ({ name: `Subject ${i}`, creditHours: 4, grade: 'A', gradePoint: 3.6 })),
        }}
        template={template}
        branding={branding}
        settings={settings}
      />,
    );
    const pages = Math.max(...texts.map((t) => t.page));
    longest = Math.max(longest, pages);
    for (const page of range(2, pages)) {
      expect(onPage(texts, page).some((t) => t.endsWith(`Maya Chen · GS-0001 · Page ${page} of ${pages}`))).toBe(true);
    }
    expect({ n, statement: pageOf(texts, /^Issued from/) }).toEqual({ n, statement: pageOf(texts, /^Jordan Ellis/) });
    expect(onPage(texts, 1).some((t) => t.startsWith('Maya Chen ·'))).toBe(false);
  }
  expect(longest).toBeGreaterThan(1);
}, 180_000);

it('repeats the roster heading only over the roster, and never splits a sitting from its date', async () => {
  const load = range(1, 30).map((i) => ({ name: `Teacher ${i}`, duties: 4 }));
  for (const days of range(3, 16)) {
    const texts = await drawnTexts(
      <InvigilationRosterPdf
        data={{
          examName: 'Third Term Exam',
          duties: range(1, days).flatMap((day) =>
            range(1, 7).map((room) => ({
              date: `2026-12-${String(day).padStart(2, '0')}`, startTime: '10:00', endTime: '13:00',
              room: `Room ${day}-${room}`, invigilators: ['Jordan Ellis'],
            })),
          ),
          load,
        }}
        template={template}
        branding={branding}
        settings={settings}
      />,
    );
    for (const page of range(1, Math.max(...texts.map((t) => t.page)))) {
      const here = onPage(texts, page);
      const hasRooms = here.some((t) => t.startsWith('Room '));
      expect({ days, page, heading: here.includes('Invigilators') }).toEqual({ days, page, heading: hasRooms });
      if (hasRooms) expect(here.some((t) => /^Dec \d+, 2026/.test(t))).toBe(true);
    }
  }
}, 180_000);

/** A5 page heights in points. */
const A5 = { portrait: 595.28, landscape: 419.53 };
const sentence = 'This is to certify that the student named above attended this school. ';

it.each(['portrait', 'landscape'] as const)('lets a long statement flow on A5 %s, on the paper and clear of itself', async (orientation) => {
  // Short, around the point where it stops fitting, and the longest a template allows.
  for (const n of [1, 3, 5, 7, 9, 14, 30]) {
  const statement = sentence.repeat(n).trim();
  const common = { issuedOn: '2026-06-12', gradeLevel: '10', statement, signatoryName: 'Jordan Ellis', student: { name: 'Maya Chen' }, verifyUrl: 'https://example.test/verify/abc' };
  const papers = [
    <CertificatePdf
      key="certificate"
      data={{ ...common, kind: 'bonafide_certificate', serialNumber: 'BC-0001' }}
      template={{ ...template, pageSize: 'A5', orientation }}
      branding={branding}
      settings={settings}
    />,
    <GradeSheetPdf
      key="grade sheet"
      data={{ ...common, kind: 'grade_sheet', format: 'school', serialNumber: 'GS-0001', academicYear: '2025-2026', examName: 'Final', subjects: [{ name: 'Mathematics', creditHours: 4, grade: 'A', gradePoint: 3.6 }] }}
      template={{ ...template, pageSize: 'A5', orientation }}
      branding={branding}
      settings={settings}
    />,
  ];
  for (const paper of papers) {
    const texts = await drawnTexts(paper);
    expect(overlaps(texts)).toEqual([]);
    expect(texts.filter((t) => t.bottom > A5[orientation]).map((t) => t.text.slice(0, 40))).toEqual([]);
    expect(pageOf(texts, /^Jordan Ellis/)).toBeGreaterThan(0);
  }
  }
}, 180_000);
