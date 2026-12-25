import { requireDevTenant } from './dev-tenant-guard';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = `${b64({ alg: 'none' })}.${b64({ 'custom:tenantId': 'tenant-1' })}.sig`;

const fetchOf = (status: number, body: unknown) => jest.fn(async () => ({ status, text: async () => JSON.stringify(body) }));

describe('requireDevTenant', () => {
  let exit: jest.SpyInstance;
  let err: jest.SpyInstance;
  beforeEach(() => {
    exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('passes for a tenant tagged internal-dev that CONFIRM_TENANT names', async () => {
    await requireDevTenant('https://x', token, 'Dev School', fetchOf(200, { name: 'Dev School', tenantTag: 'internal-dev' }));
    expect(exit).not.toHaveBeenCalled();
  });

  it('accepts a token held as the header value, and sends it once', async () => {
    const fetchImpl = fetchOf(200, { name: 'Dev School', tenantTag: 'internal-dev' });
    await requireDevTenant('https://x', `Bearer ${token}`, 'Dev School', fetchImpl);
    expect(exit).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledWith('https://x/tenants/tenant-1',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${token}` }) }));
  });

  it.each([
    ['a production tenant', 'Dev School', { name: 'Dev School', tenantTag: 'production' }, 200],
    ['an unconfirmed name', 'Other', { name: 'Dev School', tenantTag: 'internal-dev' }, 200],
    ['no CONFIRM_TENANT', undefined, { name: 'Dev School', tenantTag: 'internal-dev' }, 200],
    ['an unreadable tenant', 'Dev School', {}, 403],
  ])('exits 2 for %s', async (_l, confirm, body, status) => {
    await requireDevTenant('https://x', token, confirm as string | undefined, fetchOf(status, body));
    expect(exit).toHaveBeenCalledWith(2);
    expect(err).toHaveBeenCalled();
  });
});
