import { HttpClientService } from '@app/http-client';
import { Logger } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { RequestContext } from '../entities/base.entity';

const ctx = (tenantId = 'tenant-a-uuid'): RequestContext =>
  ({ tenantId, userId: 'u1', jwtToken: 'jwt', role: 'Accountant' }) as unknown as RequestContext;

describe('finance IdentityClientService.getRefundApprovalPolicy (FIN-7.3)', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads policies from the any-user settings route', async () => {
    httpClient.get.mockResolvedValue({ data: { policies: { refundApprovalEnabled: true, refundApprovalThreshold: 1000 } } });

    await expect(service.getRefundApprovalPolicy(ctx())).resolves.toEqual({ enabled: true, threshold: 1000 });
    expect(httpClient.get.mock.calls[0][0]).toMatch(/\/tenants\/my\/settings$/);
  });

  it.each([
    ['no policies', {}],
    ['a tenant that never set it', { policies: { defaultAttendancePolicy: 'daily_presence' } }],
    ['a non-boolean flag', { policies: { refundApprovalEnabled: 'true', refundApprovalThreshold: 1000 } }],
  ])('%s is off', async (_label, data) => {
    httpClient.get.mockResolvedValue({ data });
    await expect(service.getRefundApprovalPolicy(ctx())).resolves.toMatchObject({ enabled: false });
  });

  it('on without a threshold means every refund needs approval (threshold 0)', async () => {
    httpClient.get.mockResolvedValue({ data: { policies: { refundApprovalEnabled: true } } });
    await expect(service.getRefundApprovalPolicy(ctx())).resolves.toEqual({ enabled: true, threshold: 0 });
  });

  it('caches a success per tenant', async () => {
    httpClient.get.mockResolvedValue({ data: { policies: { refundApprovalEnabled: true, refundApprovalThreshold: 5 } } });
    await service.getRefundApprovalPolicy(ctx());
    await service.getRefundApprovalPolicy(ctx());
    expect(httpClient.get).toHaveBeenCalledTimes(1);
    await service.getRefundApprovalPolicy(ctx('tenant-b-uuid'));
    expect(httpClient.get).toHaveBeenCalledTimes(2);
  });

  it('identity down with nothing read before ⇒ null (unknown), logged; the failure is not cached', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    httpClient.get.mockRejectedValueOnce(new Error('timeout'));

    await expect(service.getRefundApprovalPolicy(ctx())).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ metric: 'refund_approval_policy.unknown' }));

    httpClient.get.mockResolvedValueOnce({ data: { policies: {} } });
    await expect(service.getRefundApprovalPolicy(ctx())).resolves.toEqual({ enabled: false, threshold: 0 });
  });

  describe('identity down after a successful read', () => {
    beforeEach(() => jest.useFakeTimers({ now: new Date('2026-11-14T00:00:00Z') }));
    afterEach(() => jest.useRealTimers());

    it('uses the last value for up to 24 h (logged as stale), then null', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      httpClient.get.mockResolvedValueOnce({ data: { policies: { refundApprovalEnabled: true, refundApprovalThreshold: 1000 } } });
      await service.getRefundApprovalPolicy(ctx());

      jest.advanceTimersByTime(2 * 60 * 1000);
      httpClient.get.mockRejectedValueOnce(new Error('timeout'));
      await expect(service.getRefundApprovalPolicy(ctx())).resolves.toEqual({ enabled: true, threshold: 1000 });
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ metric: 'refund_approval_policy.stale', tenantId: 'tenant-a-uuid' }));

      jest.advanceTimersByTime(24 * 60 * 60 * 1000);
      httpClient.get.mockRejectedValueOnce(new Error('timeout'));
      await expect(service.getRefundApprovalPolicy(ctx())).resolves.toBeNull();
    });

    it('a stale value is never served to another tenant', async () => {
      httpClient.get.mockResolvedValueOnce({ data: { policies: { refundApprovalEnabled: true } } });
      await service.getRefundApprovalPolicy(ctx());
      httpClient.get.mockRejectedValueOnce(new Error('timeout'));
      await expect(service.getRefundApprovalPolicy(ctx('tenant-b-uuid'))).resolves.toBeNull();
    });
  });
});
