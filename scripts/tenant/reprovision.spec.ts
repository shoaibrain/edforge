import { buildOnboardingDetail, parseArgs } from './reprovision';

const record = { tenantId: 't-1', tenantRegistrationId: 'r-1', tenantName: 'New School', email: 'admin@example.com', tier: 'BASIC' };

describe('reprovision', () => {
  it('is a dry run unless --execute is given', () => {
    expect(parseArgs(['--tenant', 't-1'])).toEqual({ tenantId: 't-1', execute: false });
    expect(parseArgs(['--tenant', 't-1', '--execute']).execute).toBe(true);
    expect(() => parseArgs([])).toThrow('usage');
  });

  it('sends the tenant record as it was', () => {
    expect(buildOnboardingDetail(record, 't-1')).toEqual(record);
  });

  it('refuses a missing, deleted or incomplete record', () => {
    expect(() => buildOnboardingDetail(undefined, 't-1')).toThrow('no tenant record');
    expect(() => buildOnboardingDetail({ ...record, sbtaws_active: false }, 't-1')).toThrow('deleted');
    expect(() => buildOnboardingDetail({ tenantId: 't-1' }, 't-1')).toThrow('tenantRegistrationId');
  });
});
