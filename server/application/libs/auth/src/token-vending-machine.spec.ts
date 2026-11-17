import { STSClient } from '@aws-sdk/client-sts';
import { TokenVendingMachine } from './token-vending-machine';

describe('TokenVendingMachine', () => {
  it('builds its STS client with connection and request timeouts that reject', () => {
    (STSClient as unknown as jest.Mock).mockClear();

    new TokenVendingMachine(false);

    expect(STSClient).toHaveBeenCalledWith({
      requestHandler: { connectionTimeout: 2000, requestTimeout: 5000, throwOnRequestTimeout: true },
    });
  });

  describe('assumeRoleForTenant (CORE-5.B01)', () => {
    const saved = process.env.IAM_ROLE_ARN;
    afterEach(() => {
      if (saved === undefined) delete process.env.IAM_ROLE_ARN;
      else process.env.IAM_ROLE_ARN = saved;
    });

    it('assumes the ABAC role with the tenant as the only session tag, no token involved', async () => {
      process.env.IAM_ROLE_ARN = 'arn:aws:iam::123456789012:role/abac';
      const send = (global as any).__mocks__.sts as jest.Mock;
      send.mockResolvedValueOnce({ Credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date() } });
      const creds = JSON.parse(await new TokenVendingMachine(false).assumeRoleForTenant('tenant-1', 3600));
      expect(creds.AccessKeyId).toBe('a');
      expect(send.mock.calls.at(-1)[0].params).toEqual({
        RoleArn: 'arn:aws:iam::123456789012:role/abac', RoleSessionName: 'JobSession', DurationSeconds: 3600, Tags: [{ Key: 'tenant', Value: 'tenant-1' }],
      });
    });

    it('refuses without a role or a tenant', async () => {
      delete process.env.IAM_ROLE_ARN;
      await expect(new TokenVendingMachine(false).assumeRoleForTenant('tenant-1', 3600)).rejects.toThrow('IAM_ROLE_ARN');
      process.env.IAM_ROLE_ARN = 'arn:aws:iam::123456789012:role/abac';
      await expect(new TokenVendingMachine(false).assumeRoleForTenant('', 3600)).rejects.toThrow('tenantId');
    });
  });
});
