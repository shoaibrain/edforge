/**
 * #1858 B1/B2: the school's own paper. Branding from identity maps to the
 * renderer once; the letterhead prints the Nepali name, extra lines and
 * address by the template's languages; signatures and the seal print in
 * the school's order; serif paper renders.
 */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { ClassListPdf, type ClassListTemplateConfig } from '../documents/ClassListPdf';
import { StatementPdf } from '../documents/StatementPdf';
import { SignatureBlock, captionsOf, namesOf } from '../components/SignatureBlock';
import { Document } from '../primitives/Document';
import { Page } from '../primitives/Page';
import { headerTextLines } from '../primitives/BrandedHeader';
import { footerTextOf, letterheadOf, pickSignatories, principalSignatureOf, schoolPaperFields, scriptOf, toPdfBranding } from '../core/school-paper';
import { statementDescriptor } from '../descriptors/statement';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const source = {
  branding: {
    formalName: 'Shree Sample Secondary School',
    formalNameNe: 'श्री नमुना माध्यमिक विद्यालय',
    addressLines: ['Lalitpur-4'],
    addressLinesNe: ['ललितपुर-४'],
    headerLines: [{ text: 'Estd. 2045 B.S.', textNe: 'स्थापना २०४५' }, { text: 'Affiliated to NEB' }],
    signatories: [
      { id: 'principal', role: 'principal' as const, name: 'Hari Sharma', nameNe: 'हरि शर्मा' },
      { id: 'exam', role: 'exam_controller' as const, title: 'Controller of Exams' },
      { id: 'acct', role: 'accountant' as const },
    ],
    footerText: 'Computer generated',
    footerTextNe: 'कम्प्युटरबाट तयार',
    typeface: 'serif' as const,
    colorPalette: { primary: '#123456', accent: '#654321' },
  },
  urls: { logo: 'https://x/logo.png', seal: 'https://x/seal.png', principalSignature: 'https://x/old.png', signatories: { exam: 'https://x/exam.png' } },
};

const template: ClassListTemplateConfig = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: true, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: true },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en', 'ne'],
  columns: { studentId: true, grade: true },
};
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'bikram_sambat' as const };
const isPdf = (b: Buffer) => b.length > 500 && b.subarray(0, 5).toString() === '%PDF-';

describe('toPdfBranding', () => {
  it('maps every field and the per-signatory links; the principal keeps the older signature link', () => {
    const b = toPdfBranding(source, 'Sample');
    expect(b).toMatchObject({
      schoolName: 'Shree Sample Secondary School',
      schoolNameNe: 'श्री नमुना माध्यमिक विद्यालय',
      sealSrc: 'https://x/seal.png',
      logoSrc: 'https://x/logo.png',
      primaryColor: '#123456',
      typeface: 'serif',
      footerTextNe: 'कम्प्युटरबाट तयार',
    });
    expect(b.signatories?.map((s) => [s.id, s.signatureSrc])).toEqual([
      ['principal', 'https://x/old.png'], ['exam', 'https://x/exam.png'], ['acct', undefined],
    ]);
  });

  it('gives only the school-paper fields to a renderer that builds the older ones itself', () => {
    const paper = schoolPaperFields(source);
    expect(Object.keys(paper).sort()).toEqual(
      ['addressLinesNe', 'footerText', 'footerTextNe', 'headerLines', 'schoolNameNe', 'sealSrc', 'signatories', 'taglineNe', 'typeface'],
    );
    expect(paper).not.toHaveProperty('schoolName');
    expect(Object.values(schoolPaperFields({ branding: null })).every((v) => v === undefined)).toBe(true);
  });

  it('falls back to the plain school name and has no signatories when branding is empty', () => {
    expect(toPdfBranding({ branding: null }, 'Sample')).toMatchObject({ schoolName: 'Sample', signatories: undefined });
    expect(toPdfBranding(undefined).schoolName).toBeUndefined();
  });
});

describe('letterhead lines', () => {
  const b = toPdfBranding(source);
  it('prints English, Nepali or both, from the label languages', () => {
    expect(scriptOf(['en'])).toBe('en');
    expect(scriptOf(['ne'])).toBe('ne');
    expect(scriptOf(['en', 'ne'])).toBe('both');
    const both = headerTextLines(letterheadOf(b, template).branding, 'both');
    expect(both.names).toEqual(['Shree Sample Secondary School', 'श्री नमुना माध्यमिक विद्यालय']);
    expect(both.extraLines).toEqual(['Estd. 2045 B.S. · स्थापना २०४५', 'Affiliated to NEB']);
    expect(both.address).toEqual(['Lalitpur-4', 'ललितपुर-४']);
    const ne = headerTextLines(b, 'ne');
    expect(ne.names).toEqual(['श्री नमुना माध्यमिक विद्यालय']);
    expect(ne.extraLines).toEqual(['स्थापना २०४५', 'Affiliated to NEB']);
  });

  it('keeps the older header for a school with no Nepali letterhead', () => {
    const plain = headerTextLines({ schoolName: 'A', addressLines: ['B'] }, 'both');
    expect(plain).toEqual({ names: ['A'], address: ['B'], extraLines: [] });
    expect(letterheadOf({ schoolName: 'A' }, { ...template, labelLanguages: ['en'] }).config.tagline).toBeUndefined();
  });

  it('uses the template footer first, else the school footer in the first language', () => {
    expect(footerTextOf(b, template)).toBe('Computer generated');
    expect(footerTextOf(b, { ...template, labelLanguages: ['ne'] })).toBe('कम्प्युटरबाट तयार');
    expect(footerTextOf(b, { ...template, footer: { showPageNumbers: true, text: 'Own' } })).toBe('Own');
    expect(footerTextOf({}, template)).toBeUndefined();
  });
});

describe('signatories', () => {
  const b = toPdfBranding(source);
  it('picks the asked signatories in order, else the principal', () => {
    expect(pickSignatories(b, ['acct', 'missing', 'principal']).map((s) => s.id)).toEqual(['acct', 'principal']);
    expect(pickSignatories(b).map((s) => s.id)).toEqual(['principal']);
  });

  it('gives the older single principal signature to a school with no list', () => {
    const legacy = { principalSignatureSrc: 'https://x/p.png' };
    expect(pickSignatories(legacy)).toEqual([{ id: 'principal', role: 'principal', signatureSrc: 'https://x/p.png' }]);
    expect(pickSignatories(legacy, ['principal', 'exam']).map((s) => s.id)).toEqual(['principal']);
    expect(pickSignatories({})).toEqual([]);
    expect(principalSignatureOf(legacy)).toBe('https://x/p.png');
    expect(principalSignatureOf(b)).toBe('https://x/old.png');
  });

  it('captions by title, else role wording, in the asked script; names likewise', () => {
    const [principal, exam] = b.signatories!;
    expect(captionsOf(principal, 'both')).toEqual(['Principal', 'प्रधानाध्यापक']);
    expect(captionsOf(exam, 'en')).toEqual(['Controller of Exams']);
    expect(captionsOf(exam, 'ne')).toEqual(['परीक्षा नियन्त्रक']);
    expect(namesOf(principal, 'both')).toEqual(['Hari Sharma', 'हरि शर्मा']);
    expect(namesOf(principal, 'ne')).toEqual(['हरि शर्मा']);
    expect(namesOf(exam, 'both')).toEqual([]);
  });
});

describe('rendering on the school paper', () => {
  const b = { ...toPdfBranding(source), logoSrc: PNG, sealSrc: PNG };
  b.signatories = b.signatories!.map((s) => ({ ...s, signatureSrc: PNG }));

  it('renders a class list on serif paper with the bilingual letterhead', async () => {
    const buffer = await renderToBuffer(
      <ClassListPdf
        data={{ classroomName: '6A', printedOn: '2026-11-20', rows: [{ name: 'रमेश थापा', studentNumber: 'S-1', grade: '6' }] }}
        template={template}
        branding={b}
        settings={settings}
      />,
    );
    expect(isPdf(buffer)).toBe(true);
  }, 30_000);

  it('renders a signature row with the seal, in both scripts', async () => {
    const buffer = await renderToBuffer(
      <Document title="t">
        <Page typeface="serif">
          <SignatureBlock signatories={pickSignatories(b, ['principal', 'exam', 'acct'])} sealSrc={b.sealSrc} script="both" typeface="serif" />
        </Page>
      </Document>,
    );
    expect(isPdf(buffer)).toBe(true);
  }, 30_000);

  it('renders a statement whose header carries the Nepali lines', async () => {
    const data = statementDescriptor.sampleData('PABSON', 'ne-NP');
    const tpl = statementDescriptor.defaults('PABSON', 'ne-NP');
    const buffer = await renderToBuffer(<StatementPdf data={data} template={tpl} branding={b} settings={settings} />);
    expect(isPdf(buffer)).toBe(true);
  }, 30_000);
});

describe('certificate signatories', () => {
  const { signatoriesFor } = require('../documents/CertificatePdf');
  const base = { signatories: [
    { id: 'principal', role: 'principal', name: 'A', nameNe: 'ए' },
    { id: 'exam', role: 'exam_controller', name: 'B' },
  ] } as any;
  it('puts a typed name on the first signatory and keeps the rest', () => {
    const out = signatoriesFor(base, { signatories: ['principal', 'exam'] } as any, 'Typed');
    expect(out.map((s: any) => s.name)).toEqual(['Typed', 'B']);
    expect(out[0].nameNe).toBeUndefined();
  });
  it('gives a typed name its own principal line when none is on file', () => {
    expect(signatoriesFor({} as any, {} as any, 'Typed')).toEqual([{ id: 'principal', role: 'principal', name: 'Typed' }]);
  });
  it('uses the template order', () => {
    expect(signatoriesFor(base, { signatories: ['exam'] } as any).map((s: any) => s.id)).toEqual(['exam']);
  });
});

describe('verify QR', () => {
  const { qrPath } = require('../components/VerifyQr');
  it('draws the code as squares on a square grid', () => {
    const { d, modules } = qrPath('https://example.test/verify/abc');
    expect(modules).toBeGreaterThanOrEqual(21);
    expect(d).toMatch(/^M\d+ \d+h1v1h-1z/);
  });
  it('renders a certificate with a verify code', async () => {
    const { renderCertificatePdf } = require('../documents/CertificatePdf');
    const buf: Buffer = await renderCertificatePdf({
      data: { kind: 'character_certificate', serialNumber: 'CC-2083-0001', issuedOn: '2026-12-17', student: { name: 'Test Student' }, verifyUrl: `https://example.test/verify/${'a'.repeat(131)}` },
      template: { pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 }, header: { showLogo: false, showSchoolName: true, showSchoolAddress: false, showContact: false }, footer: { showPageNumbers: false }, dateFormat: 'gregorian', numberFormat: 'western', currencyDisplay: 'symbol', labelLanguages: ['en'] },
      branding: { schoolName: 'Scoggins Middle School' },
      settings: { defaultLocale: 'en-US', defaultCurrency: '', defaultCalendarSystem: 'gregorian' },
    });
    expect(buf.subarray(0, 4).toString()).toBe('%PDF');
  });
});
