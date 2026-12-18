import { ParameterNotFound } from '@aws-sdk/client-ssm';
import { VAPID_PARAM_NAME, VapidKeyStore, parseVapidKeyPair } from './vapid-keys';
import { generateVapidKeyPair } from './web-push';

describe('parseVapidKeyPair', () => {
  it('accepts a matching pair and refuses malformed or mismatched ones', () => {
    const pair = generateVapidKeyPair();
    expect(parseVapidKeyPair(JSON.stringify(pair))).toEqual(pair);
    expect(parseVapidKeyPair('not json')).toBeNull();
    expect(parseVapidKeyPair(JSON.stringify({ publicKey: pair.publicKey }))).toBeNull();
    expect(parseVapidKeyPair(JSON.stringify({ publicKey: pair.publicKey, privateKey: generateVapidKeyPair().privateKey }))).toBeNull();
  });
});

describe('VapidKeyStore', () => {
  const pair = generateVapidKeyPair();
  it('reads the parameter once per ten minutes, decrypted, by its fixed name', async () => {
    let t = 0;
    const send = jest.fn().mockResolvedValue({ Parameter: { Value: JSON.stringify(pair) } });
    const store = new VapidKeyStore({ send } as never, () => t);
    expect(await store.get()).toEqual(pair);
    t = 9 * 60_000;
    await store.get();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].input).toEqual({ Name: VAPID_PARAM_NAME, WithDecryption: true });
    t = 11 * 60_000;
    await store.get();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('answers null when the parameter does not exist, and throws on any other SSM error', async () => {
    const missing = new VapidKeyStore({ send: jest.fn().mockRejectedValue(new ParameterNotFound({ message: 'x', $metadata: {} })) } as never);
    expect(await missing.get()).toBeNull();
    const down = new VapidKeyStore({ send: jest.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })) } as never);
    await expect(down.get()).rejects.toThrow('denied');
  });
});
