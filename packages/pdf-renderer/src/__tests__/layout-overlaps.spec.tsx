/** Long names must wrap or make room, never print over their neighbour. */

import * as React from 'react';
import { IdCardPdf, type IdCardDocumentData } from '../documents/IdCardPdf';
import { GradeSheetPdf } from '../documents/GradeSheetPdf';
import { InvigilationRosterPdf } from '../documents/InvigilationRosterPdf';
import { registerFonts } from '../core/fonts';
import { drawnTexts, overlaps } from './helpers/layout';

const school =
  'Alder Ridge International Residential and Day School for Science, Technology and the Creative Arts, Millbrook';
const name = 'Maximiliana Alexandra Oyelaran-Featherstonehaugh de la Fontaine';
const branding = { schoolName: school, addressLines: ['14 Ridge Road', 'Millbrook, NY'], phone: '(555) 014-2000' };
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

const long: IdCardDocumentData['cards'][number] = {
  name,
  studentNumber: 'AR-2026-0042',
  className: '10 A',
  rollNumber: '12',
  staffNumber: 'EMP-0007',
  designation: 'Deputy Head of Boarding and Student Wellbeing Coordinator',
  department: 'Residential Life, Pastoral Care and Counselling Services',
};

describe.each(['student', 'staff'] as const)('a %s ID card with long names', (kind) => {
  it.each(['en', 'ne'])('keeps every line clear and on the card (%s)', async (lang) => {
    const texts = await drawnTexts(
      <IdCardPdf
        data={{ kind, layout: 'single', validUntil: '2027-06-13', cards: [long] }}
        template={{ ...template, labelLanguages: [lang] }}
        branding={branding}
        settings={settings}
      />,
    );
    const front = texts.filter((t) => t.page === 1);
    expect(overlaps(front)).toEqual([]);
    expect(Math.max(...front.map((t) => t.bottom))).toBeLessThan((85.6 * 72) / 25.4 + 0.1);
  });
});

it('keeps a grade sheet parent name out of the next column', async () => {
  const texts = await drawnTexts(
    <GradeSheetPdf
      data={{
        kind: 'grade_sheet', format: 'school', serialNumber: 'GS-0001', issuedOn: '2026-06-12', gradeLevel: '10',
        academicYear: '2025-2026', examName: 'Final', gpa: 3.7, finalGrade: 'A',
        student: { name, studentNumber: 'AR-2026-0042', fatherName: name, motherName: name },
        subjects: [{ name: 'English', creditHours: 4, grade: 'A', gradePoint: 3.6 }],
      }}
      template={template}
      branding={branding}
      settings={settings}
    />,
  );
  const father = texts.findIndex((t) => /^Father/.test(t.text));
  const value = texts[father + 1];
  const mother = texts.find((t) => /^Mother/.test(t.text))!;
  expect(mother.left - value.right).toBeGreaterThanOrEqual(6);
});

it('keeps a long room name apart from the invigilators', async () => {
  const texts = await drawnTexts(
    <InvigilationRosterPdf
      data={{
        examName: 'Third Term Exam',
        duties: [{ date: '2026-12-20', startTime: '10:00', endTime: '13:00', room: 'Assembly Hall, North Wing, Upper Floor', invigilators: [name] }],
        load: [{ name, duties: 1 }],
      }}
      template={template}
      branding={branding}
      settings={settings}
    />,
  );
  const cell = texts.find((t) => t.text.startsWith('Assembly'))!;
  const names = texts.find((t) => t.text.startsWith('Maximiliana'))!;
  expect(names.left - cell.right).toBeGreaterThanOrEqual(6);
  expect(overlaps(texts)).toEqual([]);
});
