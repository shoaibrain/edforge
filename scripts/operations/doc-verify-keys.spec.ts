import { planRotation } from './doc-verify-keys';

describe('doc-verify key rotation plan', () => {
  it('starts at key 1', () => {
    expect(planRotation({}, 'PEM')).toEqual({ keyId: 1, publicKeys: { 1: 'PEM' } });
  });
  it('adds the next id and keeps every earlier public key', () => {
    expect(planRotation({ 1: 'A', 3: 'C' }, 'D')).toEqual({ keyId: 4, publicKeys: { 1: 'A', 3: 'C', 4: 'D' } });
  });
  it('retires only a key that exists', () => {
    expect(planRotation({ 1: 'A', 2: 'B' }, 'C', 1)).toEqual({ keyId: 3, publicKeys: { 2: 'B', 3: 'C' }, retired: 1 });
    expect(() => planRotation({ 1: 'A' }, 'C', 9)).toThrow('no public key 9');
  });
  it('stops at 255 keys', () => {
    expect(() => planRotation({ 255: 'X' }, 'Y')).toThrow('exhausted');
  });
});
