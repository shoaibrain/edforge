/**
 * Identity claims forensics — the comparison over fixture users.
 * Run via: `npm run test:scripts`
 */

import {
  compare,
  summarize,
  forTenant,
  tenantsNamed,
  parseTrailEvents,
  parseArgs,
  inWindow,
  isTenantGroup,
  type PoolUser,
  type IdentityUserRow,
} from './identity-claims-forensics';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';

function poolUser(over: Partial<PoolUser> & { attrs?: Record<string, string> } = {}): PoolUser {
  const { attrs, ...rest } = over;
  return {
    username: 'alice',
    sub: 'sub-alice',
    attributes: { sub: 'sub-alice', 'custom:tenantId': T1, 'custom:userRole': 'TenantUser', ...attrs },
    groups: [T1],
    ...rest,
  };
}

const row = (over: Partial<IdentityUserRow> = {}): IdentityUserRow => ({
  tenantId: T1,
  userId: 'u-alice',
  cognitoUsername: 'alice',
  cognitoSub: 'sub-alice',
  globalRole: 'TenantUser',
  status: 'active',
  ...over,
});

const checks = (f: ReturnType<typeof compare>) => f.map((x) => x.check).sort();

describe('identity claims forensics', () => {
  it('a consistent user produces no finding', () => {
    expect(compare([poolUser()], [row()], [])).toEqual([]);
  });

  it('tenant attribute that is not the user group', () => {
    const u = poolUser({ attrs: { 'custom:tenantId': T2 } });
    expect(checks(compare([u], [row()], []))).toEqual(['IDENTITY_TENANT_MISMATCH', 'IN_OTHER_TENANT_GROUP', 'NOT_IN_TENANT_GROUP']);
  });

  it('no tenant group at all', () => {
    expect(checks(compare([poolUser({ groups: [] })], [row()], []))).toEqual(['NOT_IN_TENANT_GROUP']);
  });

  it('missing tenant attribute', () => {
    const u = poolUser({ attrs: { 'custom:tenantId': '' } });
    expect(checks(compare([u], [row()], []))).toEqual(['IN_OTHER_TENANT_GROUP', 'MISSING_TENANT_ATTRIBUTE']);
  });

  it('non-tenant groups are ignored', () => {
    expect(isTenantGroup('admins')).toBe(false);
    expect(compare([poolUser({ groups: [T1, 'admins'] })], [row()], [])).toEqual([]);
  });

  it('role in the pool differs from the identity globalRole', () => {
    const u = poolUser({ attrs: { 'custom:userRole': 'TenantAdmin' } });
    const [f] = compare([u], [row()], []);
    expect(f).toMatchObject({ check: 'ROLE_MISMATCH', username: 'alice', tenantId: T1 });
    expect(f.detail).toContain('TenantAdmin');
  });

  it('matches identity rows by sub first, then by username', () => {
    expect(compare([poolUser()], [row({ cognitoUsername: 'renamed' })], [])).toEqual([]);
    expect(compare([poolUser()], [row({ cognitoSub: undefined })], [])).toEqual([]);
    expect(checks(compare([poolUser()], [row({ cognitoSub: 'x', cognitoUsername: 'y' })], []))).toEqual(['NO_IDENTITY_USER']);
  });

  it('a client-side attribute write in CloudTrail is a finding, filtered to this pool', () => {
    const events = [
      { eventName: 'UpdateUserAttributes', eventTime: '2026-10-01T00:00:00Z', sub: 'sub-alice', userPoolId: 'pool-1' },
      { eventName: 'UpdateUserAttributes', eventTime: '2026-10-02T00:00:00Z', userPoolId: 'other-pool' },
    ];
    const f = compare([poolUser()], [row()], events, 'pool-1');
    expect(f).toEqual([expect.objectContaining({ check: 'CLIENT_ATTRIBUTE_WRITE', username: 'sub-alice' })]);
  });

  it('summarize counts every check, zeros included', () => {
    const counts = summarize(compare([poolUser({ groups: [] })], [row()], []));
    expect(counts.NOT_IN_TENANT_GROUP).toBe(1);
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(1);
    expect(Object.keys(counts)).toHaveLength(7);
  });

  it('forTenant and tenantsNamed narrow by attribute or group', () => {
    const a = poolUser();
    const b = poolUser({ username: 'bob', attrs: { 'custom:tenantId': T2 }, groups: [T2, 'admins'] });
    expect(forTenant([a, b], T2).map((u) => u.username)).toEqual(['bob']);
    expect(forTenant([a, b]).length).toBe(2);
    expect(tenantsNamed([a, b])).toEqual([T1, T2]);
  });

  it('parseTrailEvents reads lookup-events output and keeps only client-side writes', () => {
    const json = JSON.stringify({
      Events: [
        {
          EventName: 'UpdateUserAttributes',
          EventTime: '2026-10-01T00:00:00Z',
          CloudTrailEvent: JSON.stringify({ additionalEventData: { sub: 'sub-alice', userPoolId: 'pool-1' } }),
        },
        { EventName: 'AdminUpdateUserAttributes', EventTime: '2026-10-01T00:00:00Z' },
        { EventName: 'SignUp', EventTime: '2026-10-03T00:00:00Z', CloudTrailEvent: 'not json' },
      ],
    });
    expect(parseTrailEvents(json)).toEqual([
      { eventName: 'UpdateUserAttributes', eventTime: '2026-10-01T00:00:00Z', username: undefined, sub: 'sub-alice', userPoolId: 'pool-1' },
      { eventName: 'SignUp', eventTime: '2026-10-03T00:00:00Z', username: undefined, sub: undefined, userPoolId: undefined },
    ]);
  });

  it('inWindow drops events before --since', () => {
    const e = [
      { eventName: 'SignUp', eventTime: '2026-07-01T00:00:00Z' },
      { eventName: 'SignUp', eventTime: '2026-09-01T00:00:00Z' },
    ];
    expect(inWindow(e, '2026-08-01')).toEqual([e[1]]);
  });

  describe('parseArgs', () => {
    const base = ['--user-pool-id', 'p', '--region', 'r', '--identity-table', 't', '--since', '2026-08-01'];
    it('requires the trail, or an explicit skip', () => {
      expect(() => parseArgs(base, {})).toThrow('--trail-events');
      expect(parseArgs([...base, '--skip-trail'], {}).skipTrail).toBe(true);
      expect(parseArgs([...base, '--trail-events', 'a.json,b.json'], {}).trailFiles).toEqual(['a.json', 'b.json']);
      expect(() => parseArgs([...base, '--trail-events', 'a.json', '--skip-trail'], {})).toThrow('not both');
    });
    it('defaults --out to the private deploy-log directory', () => {
      expect(parseArgs([...base, '--skip-trail'], {}).out).toBe('/tmp/edforge-deploys');
      expect(parseArgs([...base, '--skip-trail'], { EDFORGE_DEPLOY_LOG_DIR: '/x' }).out).toBe('/x');
    });
    it('validates --since and the required flags', () => {
      expect(() => parseArgs(['--region', 'r'], {})).toThrow('--user-pool-id');
      expect(() => parseArgs([...base.slice(0, 6), '--since', 'soon', '--skip-trail'], {})).toThrow('--since');
    });
  });
});
