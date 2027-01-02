/**
 * `<StatementPdf>` render canaries.
 *
 * Mirrors the invoice/receipt canary matrix (PABSON dual-lang + dual-date,
 * GENERIC AD + EN-only) with the same buffer-shape invariants — no byte
 * comparison, since PDFs carry timestamps and doc IDs.
 *
 * The assertions that matter beyond "it renders" are about the restatement
 * disclaimer. A statement hands a family one large number that has already
 * been invoiced; without that line a parent reasonably reads it as a fresh
 * bill. Arithmetic is not re-asserted here — `StatementsService` owns it and
 * tests it directly.
 */

import * as React from 'react';
import { renderToBuffer, Text } from '@react-pdf/renderer';
import TestRenderer from 'react-test-renderer';
import {
  StatementPdf,
  type StatementTemplateConfig,
  type StatementDocumentData,
} from '../documents/StatementPdf';
import { statementDescriptor } from '../descriptors/statement';
import { getDescriptor } from '../descriptors/registry';
import type { PdfBranding, PdfLocaleSettings } from '../descriptors/types';

const PDF_MAGIC = Buffer.from('%PDF-', 'utf-8');

function expectValidPdf(buffer: Buffer): void {
  expect(buffer).toBeInstanceOf(Buffer);
  expect(buffer.length).toBeGreaterThan(500);
  expect(buffer.subarray(0, 5).equals(PDF_MAGIC)).toBe(true);
}

function collectText(instance: TestRenderer.ReactTestInstance): string {
  const parts: string[] = [];
  for (const node of instance.findAllByType(Text as unknown as React.ComponentType)) {
    for (const child of node.children) {
      if (typeof child === 'string') parts.push(child);
    }
  }
  return parts.join(' ').replace(/\u00A0/g, ' ');
}

const branding: PdfBranding = {
  schoolName: 'Saraswati Higher Secondary School',
  formalName: 'सरस्वती माध्यमिक विद्यालय',
  addressLines: ['Ward 7, Bhaktapur', 'Bagmati Province'],
  phone: '+977-1-555-1234',
  email: 'admin@saraswati.edu.np',
  primaryColor: '#1F4E79',
  accentColor: '#FFC000',
};

const settingsPABSON: PdfLocaleSettings = {
  defaultLocale: 'ne-NP',
  defaultCurrency: 'NPR',
  defaultCalendarSystem: 'bikram_sambat',
  defaultTimeZone: 'Asia/Kathmandu',
};

const settingsGENERIC: PdfLocaleSettings = {
  defaultLocale: 'en-US',
  defaultCurrency: 'USD',
  defaultCalendarSystem: 'gregorian',
  defaultTimeZone: 'America/New_York',
};

function render(
  data: StatementDocumentData,
  template: StatementTemplateConfig,
  settings: PdfLocaleSettings,
): string {
  const tree = TestRenderer.create(
    <StatementPdf data={data} template={template} branding={branding} settings={settings} />,
  );
  try {
    return collectText(tree.root);
  } finally {
    tree.unmount();
  }
}

describe('<StatementPdf> — render canaries', () => {
  it(
    'renders a PABSON dual-language, dual-date statement',
    async () => {
      const template = statementDescriptor.defaults('PABSON', 'ne-NP');
      const data = statementDescriptor.sampleData('PABSON', 'ne-NP');
      expectValidPdf(
        await renderToBuffer(
          <StatementPdf
            data={data}
            template={template}
            branding={branding}
            settings={settingsPABSON}
          />,
        ),
      );
    },
    30_000,
  );

  it(
    'renders a GENERIC English-only statement',
    async () => {
      const template = statementDescriptor.defaults('GENERIC', 'en-US');
      const data = statementDescriptor.sampleData('GENERIC', 'en-US');
      expectValidPdf(
        await renderToBuffer(
          <StatementPdf
            data={data}
            template={template}
            branding={branding}
            settings={settingsGENERIC}
          />,
        ),
      );
    },
    30_000,
  );
});

describe('<StatementPdf> — a stored template without labelLanguages', () => {
  it.each([['missing', undefined], ['empty', []]])(
    'renders a valid PDF when labelLanguages is %s',
    async (_case, labelLanguages) => {
      const template = { ...statementDescriptor.defaults('PABSON', 'ne-NP'), labelLanguages } as unknown as StatementTemplateConfig;
      expectValidPdf(await renderToBuffer(
        <StatementPdf
          data={statementDescriptor.sampleData('PABSON', 'ne-NP')}
          template={template}
          branding={branding}
          settings={settingsPABSON}
        />,
      ));
    },
    30_000,
  );
});

describe('<StatementPdf> — the restatement disclaimer', () => {
  it('tells the reader this is not an additional charge', () => {
    const template = statementDescriptor.defaults('GENERIC', 'en-US');
    const text = render(
      statementDescriptor.sampleData('GENERIC', 'en-US'),
      template,
      settingsGENERIC,
    );

    expect(template.showRestatementNotice).toBe(true);
    expect(text).toContain('not an additional charge');
    expect(text).toContain('Balance brought forward');
  });

  it('prints the disclaimer in both languages for a dual-language template', () => {
    const text = render(
      statementDescriptor.sampleData('PABSON', 'ne-NP'),
      statementDescriptor.defaults('PABSON', 'ne-NP'),
      settingsPABSON,
    );

    expect(text).toContain('not an additional charge');
    expect(text).toContain('यो थप शुल्क होइन');
  });

  it('can be switched off by the operator', () => {
    const template = statementDescriptor.defaults('GENERIC', 'en-US');
    const text = render(statementDescriptor.sampleData('GENERIC', 'en-US'), {
      ...template,
      showRestatementNotice: false,
    }, settingsGENERIC);

    expect(text).not.toContain('not an additional charge');
  });
});

describe('<StatementPdf> — period edges', () => {
  const base = () => statementDescriptor.sampleData('GENERIC', 'en-US');
  const template = () => statementDescriptor.defaults('GENERIC', 'en-US');

  it('says so plainly when nothing happened in the period', () => {
    const text = render(
      { ...base(), lines: [], periodCharges: 0, periodPayments: 0 },
      template(),
      settingsGENERIC,
    );

    expect(text).toContain('No activity in this period.');
    // The previous balance still has to be reported — "no activity" is not
    // "nothing owed".
    expect(text).toContain('Total due');
  });

  it('warns when the ledger was cut short rather than under-reporting silently', () => {
    const withNotice = render({ ...base(), truncated: true }, template(), settingsGENERIC);
    expect(withNotice).toContain('more entries than can be shown');

    const withoutNotice = render({ ...base(), truncated: false }, template(), settingsGENERIC);
    expect(withoutNotice).not.toContain('more entries than can be shown');
  });

  it('shows the pre-EdForge carry-forward only when some of it is unsettled', () => {
    const shown = render({ ...base(), openingBalanceRemaining: 17550 }, template(), settingsGENERIC);
    expect(shown).toContain('Previous dues not yet paid');

    const settled = render({ ...base(), openingBalanceRemaining: 0 }, template(), settingsGENERIC);
    expect(settled).not.toContain('Previous dues not yet paid');

    const never = render({ ...base(), openingBalanceRemaining: undefined }, template(), settingsGENERIC);
    expect(never).not.toContain('Previous dues not yet paid');
  });
});

describe('<StatementPdf> — FIN-8.1 breakdown rows', () => {
  const base = () => statementDescriptor.sampleData('GENERIC', 'en-US');
  const template = () => statementDescriptor.defaults('GENERIC', 'en-US');
  const breakdown = {
    grossCharges: 12100,
    adjustments: -500,
    writeOffs: -3000,
    grossReceipts: 5100,
    voids: -1000,
    refunds: -250.5,
  };

  it('prints each part of the period totals on its own row', () => {
    const text = render(
      { ...base(), breakdown, periodCharges: 8600, periodPayments: 3849.5 },
      template(),
      settingsGENERIC,
    );

    for (const label of [
      'Charges raised',
      'Adjustments',
      'Written off',
      'Payments received',
      'Payments voided',
      'Refunds',
      'Charges this period (net)',
      'Payments this period (net)',
    ]) {
      expect(text).toContain(label);
    }
    expect(text).toContain('12,100.00');
    expect(text).toContain('3,000.00');
    expect(text).toContain('250.50');
    expect(text).toContain('3,849.50');
  });

  it('prints an old opening reduction as a previous-dues reduction, not a payment', () => {
    const text = render(
      { ...base(), breakdown: { ...breakdown, creditAdjustments: 2550 }, periodPayments: 6399.5 },
      template(),
      settingsGENERIC,
    );
    expect(text).toContain('Previous-dues reduction (credit) USD 2,550.00');
    expect(text).toContain('Payments received USD 5,100.00');
  });

  it('hides detail lines that are zero, but always prints the gross lines', () => {
    const text = render(
      {
        ...base(),
        breakdown: { grossCharges: 0, adjustments: 0, writeOffs: 0, grossReceipts: 0, creditAdjustments: 0, voids: 0, refunds: 0 },
      },
      template(),
      settingsGENERIC,
    );
    expect(text).toContain('Charges raised USD 0.00');
    expect(text).toContain('Payments received USD 0.00');
    for (const hidden of ['Adjustments', 'Written off', 'Previous-dues reduction', 'Payments voided', 'Refunds']) {
      expect(text).not.toContain(hidden);
    }
  });

  it('prints the totals alone for a statement without a breakdown', () => {
    const text = render({ ...base(), breakdown: undefined }, template(), settingsGENERIC);

    expect(text).toContain('Charges this period (net)');
    expect(text).not.toContain('Written off');
    expect(text).not.toContain('Payments voided');
  });

  it('hides a section\'s parts with its total when the operator turns it off', () => {
    const text = render({ ...base(), breakdown }, {
      ...template(),
      totalsSection: { showPreviousBalance: true, showPeriodCharges: false, showPeriodPayments: true },
    }, settingsGENERIC);

    expect(text).not.toContain('Written off');
    expect(text).not.toContain('Charges this period (net)');
    expect(text).toContain('Payments voided');
  });

  it(
    'renders a PDF with the breakdown in both archetypes',
    async () => {
      for (const [arch, loc, settings] of [
        ['PABSON', 'ne-NP', settingsPABSON],
        ['GENERIC', 'en-US', settingsGENERIC],
      ] as const) {
        expectValidPdf(
          await renderToBuffer(
            <StatementPdf
              data={{ ...statementDescriptor.sampleData(arch, loc), breakdown }}
              template={statementDescriptor.defaults(arch, loc)}
              branding={branding}
              settings={settings}
            />,
          ),
        );
      }
    },
    30_000,
  );
});

describe('<StatementPdf> — FIN-8.3 wording (D-11)', () => {
  const enTemplate = () => statementDescriptor.defaults('GENERIC', 'en-US');
  const neTemplate = (): StatementTemplateConfig => ({
    ...statementDescriptor.defaults('PABSON', 'ne-NP'),
    labelLanguages: ['ne', 'en'],
  });
  const withBreakdown = (lang: 'en' | 'ne'): StatementDocumentData => ({
    ...statementDescriptor.sampleData(lang === 'en' ? 'GENERIC' : 'PABSON', lang === 'en' ? 'en-US' : 'ne-NP'),
    openingBalanceRemaining: 17550,
  });

  it('names the two carry-forward figures differently', () => {
    const text = render(withBreakdown('en'), enTemplate(), settingsGENERIC);
    expect(text).toContain('Balance brought forward');
    expect(text).toContain('Previous dues not yet paid');
    expect(text).not.toContain('carry-forward');
    expect(text).not.toContain('Carried forward');
  });

  it('prints a negative closing balance as a credit, without a minus sign', () => {
    const data = { ...withBreakdown('en'), previousBalance: -1000, closingBalance: -1900, openingBalanceRemaining: 0 };
    const text = render(data, enTemplate(), settingsGENERIC);
    expect(text).toContain('Credit');
    expect(text).not.toContain('Total due');
    expect(text).toContain('1,900.00');
    expect(text).not.toContain('-1,900.00');
  });

  it('keeps "Total due" for a zero or positive closing balance', () => {
    const zero = render({ ...withBreakdown('en'), closingBalance: 0 }, enTemplate(), settingsGENERIC);
    expect(zero).toContain('Total due');
    expect(zero).not.toContain('Credit');
  });

  it('EN snapshot', () => {
    expect(render(withBreakdown('en'), enTemplate(), settingsGENERIC)).toMatchSnapshot();
    expect(
      render({ ...withBreakdown('en'), closingBalance: -1900 }, enTemplate(), settingsGENERIC),
    ).toMatchSnapshot();
  });

  it('NE snapshot', () => {
    const text = render(withBreakdown('ne'), neTemplate(), settingsPABSON);
    expect(text).toContain('अघिल्लो अवधिबाट सारिएको बाँकी');
    expect(text).toContain('भुक्तानी हुन बाँकी पुरानो बक्यौता');
    expect(text).toMatchSnapshot();
    const credit = render({ ...withBreakdown('ne'), closingBalance: -1900 }, neTemplate(), settingsPABSON);
    expect(credit).toContain('क्रेडिट (अग्रिम जम्मा)');
    expect(credit).toMatchSnapshot();
  });
});

describe('<StatementPdf> — FIN-8.4 dates', () => {
  const base = () => statementDescriptor.sampleData('GENERIC', 'en-US');
  const template = () => statementDescriptor.defaults('GENERIC', 'en-US');

  it('prints the school\'s statement date, not the UTC day of generatedAt', () => {
    const text = render(
      { ...base(), generatedAt: '2026-11-30T18:15:30Z', statementDate: '2026-12-01' },
      template(),
      settingsGENERIC,
    );
    expect(text).toContain('Statement Date Dec 1, 2026');
  });

  it('falls back to the UTC day for a statement without a statementDate', () => {
    const text = render({ ...base(), generatedAt: '2026-11-30T18:15:30Z' }, template(), settingsGENERIC);
    expect(text).toContain('Statement Date Nov 30, 2026');
  });

  it('shows a line\'s effective date under its description when it differs from the posting date', () => {
    const text = render({
      ...base(),
      lines: [
        { date: '2026-11-10', effectiveDate: '2026-10-29', description: 'Opening balance', debit: 2000, credit: 0, balance: 2000 },
        { date: '2026-11-11', effectiveDate: '2026-11-11', description: 'Tuition', debit: 100, credit: 0, balance: 2100 },
      ],
    }, template(), settingsGENERIC);
    expect(text).toContain('Amount as of Oct 29, 2026');
    expect(text).not.toContain('Amount as of Nov 11, 2026');
  });

  it('says under a back-dated payment when it was received and when it was recorded', () => {
    const text = render({
      ...base(),
      lines: [{ date: '2026-11-10', receivedDate: '2026-11-04', description: 'Payment', debit: 0, credit: 100, balance: 0 }],
    }, template(), settingsGENERIC);
    expect(text).toContain('Received Nov 4, 2026, recorded Nov 10, 2026');
  });

  it('prints the as-of date in Nepali for a Nepali-first template', () => {
    const text = render({
      ...base(),
      lines: [{ date: '2026-11-10', effectiveDate: '2026-10-29', description: 'x', debit: 1, credit: 0, balance: 1 }],
    }, { ...statementDescriptor.defaults('PABSON', 'ne-NP'), labelLanguages: ['ne', 'en'] }, settingsPABSON);
    expect(text).toContain('सम्मको रकम');
  });
});

describe('statement descriptor registration', () => {
  it('registers under the reserved FEE_STATEMENT docType', () => {
    expect(statementDescriptor.docType).toBe('FEE_STATEMENT');
    expect(getDescriptor('FEE_STATEMENT')).toBe(statementDescriptor);
  });

  it('is reachable from the package index, which is how identity resolves it', () => {
    // identity validates docType with `hasDescriptor` off this same registry;
    // if the index stopped importing the descriptor file, every statement PDF
    // would 400 at the template lookup while `nest build` stayed green.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require('../index');
    expect(pkg.statementDescriptor).toBe(statementDescriptor);
    expect(pkg.StatementPdf).toBe(StatementPdf);
  });
});
