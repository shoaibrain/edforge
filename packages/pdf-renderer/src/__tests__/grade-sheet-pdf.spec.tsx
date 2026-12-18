import { renderGradeSheetPdf, renderTranscriptPdf } from '../documents/GradeSheetPdf';
import { registerFonts } from '../core/fonts';

const template: any = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: false },
  footer: { showPageNumbers: false }, dateFormat: 'dual', numberFormat: 'western', currencyDisplay: 'symbol', labelLanguages: ['en'],
  signatories: ['principal'], showSeal: true,
};
const branding: any = { schoolName: 'Scoggins Middle School', addressLines: ['Kathmandu'] };
const settings: any = { defaultLocale: 'en-US', defaultCurrency: '', defaultCalendarSystem: 'bikram_sambat' };
const student = { name: 'Test Student', studentNumber: '2079-0142', dateOfBirth: '2010-04-14' };
const subjects = [
  { name: 'English', creditHours: 4, grade: 'A+', gradePoint: 4 },
  { name: 'Science', creditHours: 5, grade: 'A', gradePoint: 3.6, parts: [{ label: 'Th', obtained: 60, fullMarks: 75 }, { label: 'Pr', obtained: 20, fullMarks: 25 }] },
  { name: 'Nepali', creditHours: 4, grade: 'NG', notGraded: true },
];

beforeAll(() => { registerFonts(); });

describe('grade-sheet and transcript', () => {
  it.each(['see', 'neb', 'school'] as const)('renders the %s grade-sheet', async (format) => {
    const buf = await renderGradeSheetPdf({
      data: { kind: 'grade_sheet', format, serialNumber: 'GS-2083-0001', issuedOn: '2026-12-17', student, gradeLevel: '10', academicYear: '2083', examName: 'Final', subjects, gpa: 3.73, finalGrade: 'A', verifyUrl: 'https://example.test/verify/abc' },
      template, branding, settings,
    });
    expect(buf.subarray(0, 4).toString()).toBe('%PDF');
  }, 30_000);

  it('renders a transcript across years in Nepali', async () => {
    const buf = await renderTranscriptPdf({
      data: { kind: 'transcript', serialNumber: 'TR-2083-0001', issuedOn: '2026-12-17', duplicateNumber: 1, student,
        years: [{ academicYear: '2081', gradeLevel: '8', subjects, gpa: 3.5 }, { academicYear: '2082', gradeLevel: '9', subjects, gpa: 3.6 }], cumulativeGpa: 3.55 },
      template: { ...template, labelLanguages: ['ne'] }, branding, settings,
    });
    expect(buf.subarray(0, 4).toString()).toBe('%PDF');
  }, 30_000);
});
