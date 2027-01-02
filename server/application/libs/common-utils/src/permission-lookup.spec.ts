import { ForbiddenException } from '@nestjs/common';
import { asked, lookupFailed } from './permission-lookup';

describe('permission lookup', () => {
  it('turns an unanswered check into try again, and leaves a real answer alone', () => {
    expect(() => asked({ allowed: false, reason: 'Permission check unavailable' })).toThrow(expect.objectContaining({ status: 503 }));
    expect(asked({ allowed: false, reason: 'No role at this school' }).allowed).toBe(false);
    expect(asked({ allowed: true }).allowed).toBe(true);
  });

  it('tells a lookup that never answered from a refusal', () => {
    expect([new Error('timeout'), { response: { status: 500 } }, { response: { status: 429 } }].map(lookupFailed)).toEqual([true, true, true]);
    expect([new ForbiddenException(), { response: { status: 404 } }].map(lookupFailed)).toEqual([false, false]);
  });
});
