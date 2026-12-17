import { isOff, runIdToUuid } from './post-deploy-batch3';

describe('post-deploy-batch3 helpers', () => {
  it('reads only a *_DISABLED code as a flag that is off', () => {
    expect(isOff('RESIDENTIAL_DISABLED')).toBe(true);
    expect(isOff('TRANSPORT_NOT_STAFF')).toBe(false);
    expect(isOff(undefined)).toBe(false);
  });

  it('makes a stable uuid-shaped room id from a run id', () => {
    const id = runIdToUuid('AB12CD');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(runIdToUuid('AB12CD')).toBe(id);
  });
});
