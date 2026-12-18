import { currentFiscalYear, parseArgs } from './invoices';

describe('parseArgs', () => {
  it('reads every action', () => {
    expect(parseArgs(['list'])).toEqual({ action: 'list', status: 'draft' });
    expect(parseArgs(['list', 'issued'])).toEqual({ action: 'list', status: 'issued' });
    expect(parseArgs(['upgrade', 't1', '--actor', 'shoaib'])).toEqual({ action: 'upgrade', tenantId: 't1', actor: 'shoaib' });
    expect(parseArgs(['issue', 't1', 'INVOICE#2026-12-17', '--actor', 'shoaib', '--due-days', '15']))
      .toEqual({ action: 'issue', tenantId: 't1', invoiceKey: 'INVOICE#2026-12-17', actor: 'shoaib', dueDays: 15 });
    expect(parseArgs(['issue', 't1', 'INVOICE#x', '--actor', 'shoaib', '--accept-incomplete-coverage', 'yes']))
      .toEqual({ action: 'issue', tenantId: 't1', invoiceKey: 'INVOICE#x', actor: 'shoaib', acceptIncompleteCoverage: true });
    expect(parseArgs(['mark-paid', 't1', 'INVOICE#2026-12-17', '--actor', 'shoaib', '--method', 'bank', '--paid-on', '2027-01-05', '--reference', 'txn 9']))
      .toEqual({ action: 'mark-paid', tenantId: 't1', invoiceKey: 'INVOICE#2026-12-17', actor: 'shoaib', method: 'bank', paidOn: '2027-01-05', reference: 'txn 9' });
    expect(parseArgs(['amend', 't1', 'INVOICE#2026-12-17', '--actor', 'shoaib', '--peak', '140', '--reason', 'register count']))
      .toEqual({ action: 'amend', tenantId: 't1', invoiceKey: 'INVOICE#2026-12-17', actor: 'shoaib', peak: 140, reason: 'register count' });
    expect(() => parseArgs(['amend', 't1', 'INVOICE#x', '--actor', 'shoaib', '--peak', '1.5', '--reason', 'x'])).toThrow('usage');
    expect(() => parseArgs(['amend', 't1', 'INVOICE#x', '--actor', 'shoaib', '--peak', '10'])).toThrow('usage');
    expect(parseArgs(['void', 't1', 'INVOICE#2026-12-17', '--actor', 'shoaib', '--reason', 'duplicate']))
      .toEqual({ action: 'void', tenantId: 't1', invoiceKey: 'INVOICE#2026-12-17', actor: 'shoaib', reason: 'duplicate' });
  });

  it('refuses missing actors, keys, reasons, unknown methods and actions', () => {
    expect(() => parseArgs(['upgrade', 't1'])).toThrow('usage');
    expect(() => parseArgs(['issue', 't1', '--actor', 'shoaib'])).toThrow('usage');
    expect(() => parseArgs(['issue', 't1', 'INVOICE#x', '--actor', 'shoaib', '--due-days', 'soon'])).toThrow('usage');
    expect(() => parseArgs(['mark-paid', 't1', 'INVOICE#x', '--actor', 'shoaib', '--method', 'card', '--paid-on', '2027-01-05'])).toThrow('usage');
    expect(() => parseArgs(['void', 't1', 'INVOICE#x', '--actor', 'shoaib'])).toThrow('usage');
    expect(() => parseArgs(['list', 'paid'])).toThrow('usage');
    expect(() => parseArgs(['issue', 't1', 'INVOICE#x', '--actor', 'shoaib', '--accept-incomplete-coverage', 'maybe'])).toThrow('usage');
    expect(() => parseArgs(['delete', 't1'])).toThrow('usage');
  });
});

describe('currentFiscalYear', () => {
  it('follows the Nepal day and the Shrawan start of the fiscal year', () => {
    // 2026-12-17 is Poush 2083, inside fiscal year 2083-84.
    expect(currentFiscalYear(new Date('2026-12-16T18:20:00Z'))).toBe('2083-84');
    // Mid-July 2026 sits either side of 1 Shrawan 2083.
    expect(currentFiscalYear(new Date('2026-07-01T06:00:00Z'))).toBe('2082-83');
    expect(currentFiscalYear(new Date('2026-08-01T06:00:00Z'))).toBe('2083-84');
  });
});
