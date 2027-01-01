import { IdentityClientService } from './identity-client.service';

describe('academics IdentityClientService.getBranding', () => {
  const previous = process.env.INTERNAL_API_KEY;
  afterEach(() => {
    if (previous === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = previous;
  });

  it('asks as our own service, so printed papers keep their signature and seal', async () => {
    process.env.INTERNAL_API_KEY = 'test-internal-key';
    const httpClient = { get: jest.fn().mockResolvedValue({ data: { branding: null } }) };
    const service = new IdentityClientService(httpClient as never);

    await service.getBranding('s1', { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as never);

    expect(httpClient.get.mock.calls[0][1]).toEqual({ headers: { 'x-internal-api-key': 'test-internal-key' } });
  });
});
