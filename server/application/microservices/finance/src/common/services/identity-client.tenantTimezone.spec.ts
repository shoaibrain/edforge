import { HttpClientService } from '@app/http-client';
import { Logger } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { RequestContext } from '../entities/base.entity';

const ctx = (tenantId = 'tenant-a-uuid'): RequestContext =>
  ({ tenantId, userId: 'u1', jwtToken: 'jwt', role: 'Accountant' }) as unknown as RequestContext;

describe('finance IdentityClientService.getTenantTimezone', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => warnSpy.mockRestore());

  it("reads regional.defaultTimezone from the any-user route, not the TenantAdmin one", async () => {
    httpClient.get.mockResolvedValue({ data: { regional: { defaultTimezone: 'Asia/Kathmandu' } } });

    await expect(service.getTenantTimezone(ctx())).resolves.toBe('Asia/Kathmandu');

    const [url, , options] = httpClient.get.mock.calls[0];
    expect(url).toMatch(/\/tenants\/my\/settings$/);
    expect(options).toMatchObject({ tenantId: 'tenant-a-uuid', jwtToken: 'jwt' });
  });

  it('caches a success per tenant', async () => {
    httpClient.get.mockResolvedValue({ data: { regional: { defaultTimezone: 'Asia/Kathmandu' } } });

    await service.getTenantTimezone(ctx());
    await service.getTenantTimezone(ctx());
    expect(httpClient.get).toHaveBeenCalledTimes(1);

    await service.getTenantTimezone(ctx('tenant-b-uuid'));
    expect(httpClient.get).toHaveBeenCalledTimes(2);
  });

  it('returns null without caching when identity fails', async () => {
    httpClient.get.mockRejectedValueOnce(new Error('503'));
    await expect(service.getTenantTimezone(ctx())).resolves.toBeNull();

    httpClient.get.mockResolvedValue({ data: { regional: { defaultTimezone: 'Asia/Kathmandu' } } });
    await expect(service.getTenantTimezone(ctx())).resolves.toBe('Asia/Kathmandu');
    expect(httpClient.get).toHaveBeenCalledTimes(2);
  });

  it('returns null for a missing or invalid zone', async () => {
    httpClient.get.mockResolvedValueOnce({ data: { regional: {} } });
    await expect(service.getTenantTimezone(ctx())).resolves.toBeNull();

    httpClient.get.mockResolvedValueOnce({ data: { regional: { defaultTimezone: 'Mars/Olympus_Mons' } } });
    await expect(service.getTenantTimezone(ctx())).resolves.toBeNull();
  });
});
