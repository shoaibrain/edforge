import { ServiceUnavailableException } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';

/** CORE-3.B02: link-guardian's tenant-user check. */
describe('IdentityClientService.userExistsInTenant', () => {
  const ctx = { tenantId: 't', userId: 'op', jwtToken: 'j', userRole: 'TenantUser' };
  const client = (get: jest.Mock) => new IdentityClientService({ get } as never);

  it('reads the intra-tenant display-name route with the caller\'s context', async () => {
    const get = jest.fn().mockResolvedValue({ data: { userId: 'u', displayName: 'Asha Rai' } });
    await expect(client(get).userExistsInTenant('u', ctx as never)).resolves.toBe(true);
    expect(get.mock.calls[0][0]).toMatch(/\/users\/u\/display-name$/);
    expect(get.mock.calls[0][2]).toBe(ctx);
  });

  it('a null display name (no such user in the tenant) is false; so is a 404', async () => {
    await expect(client(jest.fn().mockResolvedValue({ data: { displayName: null } })).userExistsInTenant('u', ctx as never)).resolves.toBe(false);
    await expect(client(jest.fn().mockRejectedValue({ response: { status: 404 } })).userExistsInTenant('u', ctx as never)).resolves.toBe(false);
  });

  it('a transport failure throws instead of reading as "no user"', async () => {
    await expect(client(jest.fn().mockRejectedValue(new Error('down'))).userExistsInTenant('u', ctx as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
