import { requireApiBase } from './api-base';

describe('requireApiBase (#536)', () => {
  const exit = ((code: number) => { throw new Error(`exit ${code}`); }) as (code: number) => never;
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('returns the named variable without a trailing slash', () => {
    expect(requireApiBase('API_BASE_URL', { API_BASE_URL: 'https://example.test/stage/' }, exit)).toBe('https://example.test/stage');
  });

  it('exits 2 when the variable is missing or blank, never falling back to a host', () => {
    expect(() => requireApiBase('API_BASE_URL', {}, exit)).toThrow('exit 2');
    expect(() => requireApiBase('API_BASE', { API_BASE: '  ' }, exit)).toThrow('exit 2');
  });
});
