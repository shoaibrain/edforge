import { HttpClientService } from '@app/http-client';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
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

  it('fails closed with 503 REFUND_APPROVAL_POLICY_UNAVAILABLE and does not cache the failure', async () => {
    httpClient.get.mockRejectedValueOnce(new Error('timeout'));

    const err = await service.getRefundApprovalPolicy(ctx()).catch(e => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: 'REFUND_APPROVAL_POLICY_UNAVAILABLE' });

    httpClient.get.mockResolvedValueOnce({ data: { policies: {} } });
    await expect(service.getRefundApprovalPolicy(ctx())).resolves.toEqual({ enabled: false, threshold: 0 });
  });
});
