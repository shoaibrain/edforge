/**
 * #1858 B5: each certificate kind renders to a valid PDF on the letterhead,
 * in both label languages, as an original and as a duplicate.
 */
import * as React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { CertificatePdf, type CertificateDocumentData } from '../documents/CertificatePdf';
import { t } from '../core/i18n';
import type { PdfTemplateConfig } from '../descriptors/types';

const template: PdfTemplateConfig = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: false },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
};
const branding = { schoolName: 'Sample Secondary School', addressLines: ['Ward 4, Sample Town'] };
const settings = { defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'bikram_sambat' as const };
const student = { name: 'Asha Rai', studentNumber: 'S-001', dateOfBirth: '2012-05-01', fatherName: 'रमेश राई', admissionDate: '2020-04-14' };

const render = (data: Partial<CertificateDocumentData>, over: Partial<PdfTemplateConfig> = {}) =>
  renderToBuffer(
    <CertificatePdf
      data={{ kind: 'transfer_certificate', serialNumber: 'TC-2083-0001', issuedOn: '2026-12-17', student, ...data }}
      template={{ ...template, ...over }}
      branding={branding}
      settings={settings}
    />,
  );

const isPdf = (b: Buffer) => b.length > 500 && b.subarray(0, 5).toString() === '%PDF-';

describe('CertificatePdf (#1858 B5)', () => {
  it('renders a transfer certificate with leaving details', async () => {
    expect(isPdf(await render({ gradeLevel: '8', leavingDate: '2026-12-10', leavingReason: 'Family moved', conduct: 'Good' }))).toBe(true);
  }, 30_000);

  it('renders a character certificate in Nepali labels with B.S. dates only', async () => {
    expect(isPdf(await render({ kind: 'character_certificate', serialNumber: 'CC-2083-0004', conduct: 'राम्रो' }, { labelLanguages: ['ne'], dateFormat: 'bikram_sambat' }))).toBe(true);
  }, 30_000);

  it('renders a bonafide certificate as a duplicate with the school wording', async () => {
    expect(isPdf(await render({ kind: 'bonafide_certificate', serialNumber: 'BC-2083-0002', purpose: 'Bank account', duplicateNumber: 1, statement: 'Our own words.' }))).toBe(true);
  }, 30_000);

  it('has every label in both languages', () => {
    const keys = ['transfer_certificate', 'character_certificate', 'bonafide_certificate', 'serial', 'issuedOn', 'duplicate', 'name', 'studentNumber', 'emisId',
      'dateOfBirth', 'father', 'mother', 'admissionDate', 'lastGrade', 'currentGrade', 'leavingDate', 'leavingReason', 'conduct', 'purpose', 'remarks',
      'tcStatement', 'ccStatement', 'bcStatement', 'signature'];
    for (const key of keys) {
      expect(t('certificate', key, 'en')).not.toBe(key);
      expect(t('certificate', key, 'ne')).not.toBe(key);
    }
  });
});
