/**
 * The faults that repeated across printed papers: a paper without the school's
 * logo or address, and an English default tagline on a Nepali paper.
 */
import * as React from 'react';
import { registerFonts } from '../core/fonts';
import { letterheadOf } from '../core/school-paper';
import { getDescriptor, getRegisteredDocTypes } from '../descriptors/registry';
import '../descriptors/invoice';
import '../descriptors/receipt';
import '../descriptors/statement';
import { SeatPlanPdf } from '../documents/SeatPlanPdf';
import { InvigilationRosterPdf } from '../documents/InvigilationRosterPdf';
import { drawnTexts } from './helpers/layout';

beforeAll(() => registerFonts());

it('covers the money papers', () => expect(getRegisteredDocTypes().length).toBeGreaterThanOrEqual(3));

const branding = { schoolName: 'Alder Ridge School', addressLines: ['12 Alder Road'] };
const settings = { defaultLocale: 'en-US' as const, defaultCurrency: 'USD' as const, defaultCalendarSystem: 'gregorian' as const, defaultTimeZone: 'America/New_York' };

describe.each([...getRegisteredDocTypes()])('the %s paper', (id) => {
  const template = getDescriptor(id as any).defaults('PABSON', 'ne-NP') as any;

  it('adds no tagline the school did not give', () => {
    expect(letterheadOf(branding, template).config.tagline).toBeUndefined();
  });

  it('prints the tagline the school gave on an English paper', () => {
    const english = { ...template, labelLanguages: ['en'] };
    expect(letterheadOf({ ...branding, tagline: 'Learn and lead' }, english).config.tagline).toBe('Learn and lead');
  });

  it('prints no English tagline on a Nepali paper', () => {
    const nepali = { ...template, labelLanguages: ['ne'] };
    expect(letterheadOf({ ...branding, tagline: 'Education for All' }, nepali).config.tagline).toBeUndefined();
  });
});

describe.each([
  ['seat plan', SeatPlanPdf, { examName: 'Final', rooms: [] }],
  ['invigilation roster', InvigilationRosterPdf, { examName: 'Final', duties: [], load: [] }],
] as const)('the %s', (_name, Paper, data) => {
  it('carries the school address', async () => {
    const template = { pageSize: 'A4', header: { showLogo: true, showSchoolName: true, showSchoolAddress: true, showContact: true }, footer: {}, labelLanguages: ['en'] };
    const text = (await drawnTexts(<Paper data={data as any} template={template as any} branding={branding} settings={settings} />)).map((t) => t.text);
    expect(text).toEqual(expect.arrayContaining(['Alder Ridge School', '12 Alder Road']));
  });
});
