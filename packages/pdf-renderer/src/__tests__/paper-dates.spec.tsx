/**
 * The date as it lands on a rendered paper: written out on an English
 * Gregorian paper, ISO on a Nepali one and inside a dual pair.
 */

import * as React from 'react';
import { IdCardPdf } from '../documents/IdCardPdf';
import { ClassListPdf } from '../documents/ClassListPdf';
import { registerFonts } from '../core/fonts';
import { drawnTexts } from './helpers/layout';

const settings = { defaultLocale: 'en-US' as const, defaultCurrency: 'NPR' as const, defaultCalendarSystem: 'gregorian' as const, defaultTimeZone: 'Asia/Kathmandu' };
const branding = { schoolName: 'Alder Ridge School' };
const template = (lang: 'en' | 'ne', dateFormat: 'gregorian' | 'dual'): any => ({
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: false, showSchoolName: true, showSchoolAddress: false, showContact: false },
  footer: { showPageNumbers: false, showSignatureLine: false }, dateFormat, numberFormat: 'western',
  currencyDisplay: 'iso-code', labelLanguages: [lang],
});
const printed = async (paper: React.ReactElement) => (await drawnTexts(paper)).map((t) => t.text).join(' ').replace(/\s+/g, ' ');

const classList = (lang: 'en' | 'ne', dateFormat: 'gregorian' | 'dual') =>
  <ClassListPdf data={{ classroomName: 'Grade 10 A', printedOn: '2026-04-28', rows: [] }} template={template(lang, dateFormat)} branding={branding} settings={settings} />;
const staffCard = (lang: 'en' | 'ne') =>
  <IdCardPdf data={{ layout: 'single', kind: 'staff', validUntil: '2027-04-13', cards: [{ name: 'Maya Chen' }] } as any} template={template(lang, 'gregorian')} branding={branding} settings={settings} />;

beforeAll(() => registerFonts());

it('writes the date out on an English paper', async () => {
  expect(await printed(staffCard('en'))).toContain('Apr 13, 2027');
  expect(await printed(classList('en', 'gregorian'))).toContain('Apr 28, 2026');
}, 60_000);

it('keeps ISO on a Nepali paper', async () => {
  expect(await printed(staffCard('ne'))).toContain('2027-04-13');
  expect(await printed(classList('ne', 'gregorian'))).toContain('2026-04-28');
}, 60_000);

it('keeps ISO as the A.D. half of a dual pair', async () => {
  const text = await printed(classList('en', 'dual'));
  expect(text).toContain('2026-04-28');
  expect(text).not.toContain('Apr 28');
}, 60_000);
