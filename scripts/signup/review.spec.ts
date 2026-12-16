import { invoke, parseArgs, WORKER_FUNCTION } from './review';

describe('parseArgs', () => {
  it('reads list, approve and reject', () => {
    expect(parseArgs(['list'])).toEqual({ action: 'list' });
    expect(parseArgs(['approve', 's1', '--actor', 'owner'])).toEqual({ action: 'approve', signupId: 's1', actor: 'owner' });
    expect(parseArgs(['reject', 's1', '--actor', 'owner', '--reason', 'not a school'])).toEqual({ action: 'reject', signupId: 's1', actor: 'owner', reason: 'not a school' });
  });

  it('refuses a decision without an actor, a rejection without a reason, and unknown actions', () => {
    expect(() => parseArgs(['approve', 's1'])).toThrow('usage');
    expect(() => parseArgs(['reject', 's1', '--actor', 'owner'])).toThrow('usage');
    expect(() => parseArgs(['approve', '--actor', 'owner'])).toThrow('usage');
    expect(() => parseArgs(['delete', 's1'])).toThrow('usage');
  });
});

describe('invoke', () => {
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

  it('invokes the worker with the payload and returns its answer', async () => {
    const send = jest.fn().mockResolvedValue({ Payload: enc({ approved: 's1' }) });
    await expect(invoke({ send } as never, { action: 'approve', signupId: 's1', actor: 'owner' })).resolves.toEqual({ approved: 's1' });
    const input = send.mock.calls[0][0].input;
    expect(input.FunctionName).toBe(WORKER_FUNCTION);
    expect(JSON.parse(new TextDecoder().decode(input.Payload))).toEqual({ action: 'approve', signupId: 's1', actor: 'owner' });
  });

  it('turns a function error into a thrown error with its message', async () => {
    const send = jest.fn().mockResolvedValue({ FunctionError: 'Unhandled', Payload: enc({ errorMessage: 'No trial slot is free' }) });
    await expect(invoke({ send } as never, { action: 'list' })).rejects.toThrow('No trial slot is free');
  });
});
