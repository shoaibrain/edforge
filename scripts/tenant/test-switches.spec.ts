import { FEATURE_FLAG_KEYS, schoolFeaturesSchema } from '@aibrains/shared-types';
import { ACADEMIC_FLAGS, TEST_TENANTS_ALL_ON_KEY } from '../../server/application/libs/common-utils/src/academic-flags';
import { Refusal, SCHOOL_SWITCHES, TENANT_SWITCHES, assertTestTenant, parseArgs, switchesOff, withTenantAllOn } from './test-switches';

const T = '11111111-aaaa-4aaa-8aaa-111111111111';
const OTHER = '22222222-bbbb-4bbb-8bbb-222222222222';

describe('test-switches: which tenants qualify', () => {
  const meta = { name: 'Test School', tenantTag: 'internal-dev' };

  it('accepts an internal-* tenant, in dry run and with the exact name', () => {
    expect(() => assertTestTenant(meta, { execute: false })).not.toThrow();
    expect(() => assertTestTenant(meta, { execute: true, confirmName: 'Test School' })).not.toThrow();
  });

  it.each([
    ['no METADATA row', undefined],
    ['no tag', { name: 'Test School' }],
    ['the production tag', { name: 'Test School', tenantTag: 'production' }],
    ['a tag that only starts like a test tag', { name: 'Test School', tenantTag: 'internal' }],
    ['a tag with other characters', { name: 'Test School', tenantTag: 'internal-Dev' }],
  ])('refuses a tenant with %s, even in dry run', (_label, m) => {
    expect(() => assertTestTenant(m, { execute: false })).toThrow(Refusal);
  });

  it('refuses --execute without the exact tenant name', () => {
    expect(() => assertTestTenant(meta, { execute: true, confirmName: 'test school' })).toThrow(Refusal);
    expect(() => parseArgs(['--execute'])).toThrow('--confirm-name');
  });
});

describe('test-switches: the switches come from what the code declares', () => {
  it('covers every school feature and every tenant feature flag', () => {
    expect(SCHOOL_SWITCHES).toEqual(Object.keys(schoolFeaturesSchema.shape));
    expect(SCHOOL_SWITCHES.length).toBeGreaterThan(0);
    expect(TENANT_SWITCHES).toEqual([...FEATURE_FLAG_KEYS]);
  });

  it('lists only the switches that are not already true', () => {
    expect(switchesOff({ attendance: true, grades: false }, ['attendance', 'grades', 'staffAttendance'])).toEqual(['grades', 'staffAttendance']);
    expect(switchesOff(undefined, ['attendance'])).toEqual(['attendance']);
  });

  it('every service that holds an academic flag is in the default service list', () => {
    const services = new Set(Object.values(ACADEMIC_FLAGS));
    for (const s of services) expect(parseArgs([]).services).toContain(s);
    expect(parseArgs([]).services).toContain('finance');
  });
});

describe('test-switches: the runtime-flag parameter edit', () => {
  it('adds the tenant to the list and keeps every other key as it was', () => {
    const before = { acadRollNumbers: 'warn', [`acadDiary@tenant:${OTHER}`]: 'on', [TEST_TENANTS_ALL_ON_KEY]: OTHER };
    const after = JSON.parse(withTenantAllOn(JSON.stringify(before), T)!);
    expect(after).toEqual({ ...before, [TEST_TENANTS_ALL_ON_KEY]: `${OTHER},${T}` });
  });

  it('starts the list when there is none, and does nothing when the tenant is listed', () => {
    expect(JSON.parse(withTenantAllOn('{}', T)!)).toEqual({ [TEST_TENANTS_ALL_ON_KEY]: T });
    expect(withTenantAllOn(JSON.stringify({ [TEST_TENANTS_ALL_ON_KEY]: `${OTHER}, ${T}` }), T)).toBeUndefined();
  });

  it.each([['not JSON', 'nope'], ['an array', '[]'], ['a list that is not a string', JSON.stringify({ [TEST_TENANTS_ALL_ON_KEY]: [T] })]])(
    'refuses a parameter that is %s',
    (_label, raw) => expect(() => withTenantAllOn(raw, T)).toThrow(Refusal),
  );

  it('refuses to grow the parameter past 4 KB', () => {
    expect(() => withTenantAllOn(JSON.stringify({ filler: 'x'.repeat(4060) }), T)).toThrow(Refusal);
  });
});
