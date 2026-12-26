import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HttpClientService } from '@app/http-client';
import { IdentityClientService } from './identity-client.service';

describe('checkPermission with a slow or failing identity', () => {
  const post = jest.fn();
  let service: IdentityClientService;
  let errors: jest.SpyInstance;

  const ask = () => service.checkPermission('u1', 'exams', 'view', 's1', { tenantId: 't1', userId: 'u1', jwtToken: 'j' } as never);
  const never = () => new Promise<never>(() => undefined);

  beforeEach(async () => {
    jest.useFakeTimers();
    post.mockReset();
    errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const module = await Test.createTestingModule({ providers: [IdentityClientService, { provide: HttpClientService, useValue: { post, get: jest.fn() } }] }).compile();
    service = module.get(IdentityClientService);
  });
  afterEach(() => {
    jest.useRealTimers();
    errors.mockRestore();
  });

  it('recovers when the first attempt is too slow', async () => {
    post.mockImplementationOnce(never).mockResolvedValueOnce({ data: { allowed: true } });
    const answer = ask();
    await jest.advanceTimersByTimeAsync(6000);
    await expect(answer).resolves.toEqual({ allowed: true });
  });

  it('after three failed attempts says unavailable, not no, and logs it', async () => {
    post.mockRejectedValue(new Error('socket hang up'));
    const answer = ask();
    await jest.advanceTimersByTimeAsync(2000);
    await expect(answer).resolves.toMatchObject({ allowed: false, reason: expect.stringMatching(/^Permission check unavailable/) });
    expect(post).toHaveBeenCalledTimes(3);
    expect(errors.mock.calls.some(([line]) => String(line).includes('checkPermission FAILED'))).toBe(true);
  });
});
