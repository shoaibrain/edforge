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
});
