import { offboardCommand, parseArgs, payloadFor } from './offboarding';

describe('scripts/tenant/offboarding', () => {
  it('parses a command, the tenant and the options; dry run is the default', () => {
    expect(parseArgs(['status', '--tenant', 't-1'])).toMatchObject({ command: 'status', tenantId: 't-1', execute: false, hours: 72 });
    expect(parseArgs(['start', '--tenant', 't-1', '--retention-days', '14', '--confirm-production', '--confirm-name', 'Test School', '--execute'])).toMatchObject({
      command: 'start', retentionDays: 14, confirmProduction: true, confirmName: 'Test School', execute: true,
    });
    expect(() => parseArgs(['purge', '--tenant', 't-1'])).toThrow(/usage/);
    expect(() => parseArgs(['start'])).toThrow(/usage/);
    expect(() => parseArgs(['start', '--tenant'])).toThrow(/needs a value/);
    expect(() => parseArgs(['start', '--tenant', 't', '--force'])).toThrow(/unknown option/);
    expect(() => parseArgs(['link', '--tenant', 't', '--hours', '200'])).toThrow(/168/);
  });

  it('sends the confirmation fields only with start; link, receipt and delete only read the status', () => {
    const start = payloadFor(parseArgs(['start', '--tenant', 't-1', '--confirm-production', '--confirm-name', 'X']));
    expect(start).toMatchObject({ action: 'start', tenantId: 't-1', confirmProduction: true, confirmTenantName: 'X' });
    expect(payloadFor(parseArgs(['cancel', '--tenant', 't-1']))).toEqual({ action: 'cancel', tenantId: 't-1' });
    for (const c of ['link', 'receipt', 'delete']) expect(payloadFor(parseArgs([c, '--tenant', 't-1']))).toEqual({ action: 'status', tenantId: 't-1' });
    expect(payloadFor(parseArgs(['start', '--tenant', 't-1'])).confirmProduction).toBeUndefined();
  });

  it('hands deletion to the existing offboarding request', () => {
    expect(offboardCommand('t-1')).toBe('npx tsx scripts/tenant/offboard.ts --tenant t-1 --confirm-production --execute');
  });
});
