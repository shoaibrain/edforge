/** The lookup runs on every signed-in request: however the store misbehaves, a school keeps working. */
import { Logger } from '@nestjs/common';
import { SessionRevocationGate } from './session-revocation';

const bearer = (person: number) =>
  `h.${Buffer.from(JSON.stringify({ sub: `u${person}`, 'custom:tenantId': 't1', auth_time: 1 })).toString('base64url')}.s`;

describe('500 people signed in while the store misbehaves', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}));
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  const stores: Array<[string, () => Promise<boolean>]> = [
    ['throttles', () => Promise.reject(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }))],
    ['refuses access', () => Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))],
    ['never answers', () => new Promise<boolean>(() => {})],
    ['answers after 10 s that the person is removed', () => new Promise<boolean>((done) => setTimeout(() => done(true), 10_000))],
  ];

  it.each(stores)('%s: everyone is let through within 1.5 s', async (_name, isRevoked) => {
    jest.useFakeTimers();
    const gate = new SessionRevocationGate({ isRevoked }, { name: 'm' });
    let through = 0;
    const all = Promise.all(Array.from({ length: 500 }, (_, i) => gate.check(bearer(i)).then(() => { through += 1; })));
    await jest.advanceTimersByTimeAsync(1_500);
    expect(through).toBe(500);
    await all;
  });

  it('a "removed" answer that arrives late refuses the next request', async () => {
    jest.useFakeTimers();
    const isRevoked = jest.fn(() => new Promise<boolean>((done) => setTimeout(() => done(true), 3_000)));
    const gate = new SessionRevocationGate({ isRevoked }, { name: 'm' });
    const first = gate.check(bearer(1));
    await jest.advanceTimersByTimeAsync(1_500);
    await expect(first).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(1_500);
    await expect(gate.check(bearer(1))).rejects.toThrow('Session has been revoked');
    expect(isRevoked).toHaveBeenCalledTimes(1);
  });
});
