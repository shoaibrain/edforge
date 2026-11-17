import { internalApiKeys, matchesInternalApiKey } from './internal-api-key';

describe('internal API key helpers (CORE-1.B11)', () => {
  it('accepts the current and the previous key, skipping unset ones', () => {
    expect(internalApiKeys({ INTERNAL_API_KEY: 'a', INTERNAL_API_KEY_PREVIOUS: 'b' })).toEqual(['a', 'b']);
    expect(internalApiKeys({ INTERNAL_API_KEY: 'a' })).toEqual(['a']);
    expect(internalApiKeys({})).toEqual([]);
  });

  it('matches any accepted key exactly', () => {
    expect(matchesInternalApiKey('b', ['a', 'b'])).toBe(true);
    expect(matchesInternalApiKey('c', ['a', 'b'])).toBe(false);
    expect(matchesInternalApiKey('', ['a'])).toBe(false);
    expect(matchesInternalApiKey(undefined, ['a'])).toBe(false);
    expect(matchesInternalApiKey(['a'], ['a'])).toBe(false);
    expect(matchesInternalApiKey('aa', ['a'])).toBe(false);
  });
});
