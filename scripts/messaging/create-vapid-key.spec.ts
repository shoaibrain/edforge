import { putParameterInput } from './create-vapid-key';

describe('create-vapid-key', () => {
  it('writes a standard-tier SecureString under the fixed name, with no overwrite flag', () => {
    const input = JSON.parse(putParameterInput({ publicKey: 'pub', privateKey: 'priv' }));
    expect(input).toMatchObject({ Name: '/edforge/messaging/vapid', Type: 'SecureString', Tier: 'Standard' });
    expect(input.Overwrite).toBeUndefined();
    expect(JSON.parse(input.Value)).toEqual({ publicKey: 'pub', privateKey: 'priv' });
  });
});
