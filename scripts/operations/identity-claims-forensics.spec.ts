/**
 * Identity claims forensics — the comparison over fixture users, the loaders
 * over a mock client, and the argument rules. Run via: `npm run test:scripts`
 */

import {
  compare,
  summarize,
  forTenant,
  tenantsNamed,
  parseTrailEvents,
  trailCoverage,
  parseArgs,
  inWindow,
  isTenantGroup,
  redact,
  writeCheck,
  parseExpected,
  loadPool,
  loadIdentityRows,
  countsAsFinding,
  type PoolUser,
  type IdentityUserRow,
  type Inputs,
} from './identity-claims-forensics';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';

function poolUser(over: Partial<PoolUser> & { attrs?: Record<string, string> } = {}): PoolUser {
  const { attrs, ...rest } = over;
  return {
    username: 'alice',
    sub: 'sub-alice',
    status: 'CONFIRMED',
    enabled: true,
    attributes: {
      sub: 'sub-alice',
      'custom:tenantId': T1,
      'custom:userRole': 'TenantUser',
      'custom:tenantTier': 'BASIC',
      'custom:tenantName': 'basic',
      ...attrs,
    },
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

const run = (over: Partial<Inputs>) => compare({ users: [poolUser()], identityUsers: [row()], events: [], ...over });
const checks = (f: ReturnType<typeof compare>) => f.map((x) => x.check).sort();

describe('identity claims forensics', () => {
  it('a consistent user produces no finding', () => {
    expect(run({ metadata: [{ tenantId: T1, tier: 'BASIC', name: 'basic' }] })).toEqual([]);
  });

  it('tenant attribute that is not the user group', () => {
    const u = poolUser({ attrs: { 'custom:tenantId': T2 } });
    expect(checks(run({ users: [u] }))).toEqual(['IDENTITY_TENANT_MISMATCH', 'IN_OTHER_TENANT_GROUP', 'NOT_IN_TENANT_GROUP']);
  });

  it('no tenant group at all', () => {
    expect(checks(run({ users: [poolUser({ groups: [] })] }))).toEqual(['NOT_IN_TENANT_GROUP']);
  });

  it('missing tenant attribute', () => {
    const u = poolUser({ attrs: { 'custom:tenantId': '' } });
    expect(checks(run({ users: [u] }))).toEqual(['IN_OTHER_TENANT_GROUP', 'MISSING_TENANT_ATTRIBUTE']);
  });

  it('non-tenant groups are ignored', () => {
    expect(isTenantGroup('admins')).toBe(false);
    expect(run({ users: [poolUser({ groups: [T1, 'admins'] })] })).toEqual([]);
  });

  it('role in the pool differs from the identity globalRole', () => {
    const f = run({ users: [poolUser({ attrs: { 'custom:userRole': 'TenantAdmin' } })] });
    expect(f).toEqual([expect.objectContaining({ check: 'ROLE_MISMATCH', username: 'alice', tenantId: T1 })]);
    expect(f[0].detail).toContain('TenantAdmin');
  });

  it('a legacy role name is a note, not a finding', () => {
    const f = run({ users: [poolUser({ attrs: { 'custom:userRole': 'StandardUser' } })] });
    expect(checks(f)).toEqual(['ROLE_LEGACY_NAME']);
    expect(f.some(countsAsFinding)).toBe(false);
  });

  it('matches identity rows by sub first, then by username', () => {
    expect(run({ identityUsers: [row({ cognitoUsername: 'renamed' })] })).toEqual([]);
    expect(run({ identityUsers: [row({ cognitoSub: undefined })] })).toEqual([]);
    expect(checks(run({ identityUsers: [row({ cognitoSub: 'x', cognitoUsername: 'y' })] }))).toEqual([
      'IDENTITY_ROW_NOT_IN_POOL',
      'NO_IDENTITY_USER',
    ]);
  });

  it('a user still at first sign-in with no USER row is a note; past first sign-in it is a finding', () => {
    const pending = run({ users: [poolUser({ status: 'FORCE_CHANGE_PASSWORD' })], identityUsers: [] });
    expect(checks(pending)).toEqual(['NOT_SIGNED_IN_YET']);
    expect(checks(run({ identityUsers: [] }))).toEqual(['NO_IDENTITY_USER']);
  });

  describe('USER rows under several tenants', () => {
    const own = row();
    const stray = row({ tenantId: T2, userId: 'u-alice-2', globalRole: 'TenantAdmin' });

    it.each([
      ['own first', [own, stray]],
      ['stray first', [stray, own]],
    ])('is reported whatever the load order (%s)', (_label, rows) => {
      const f = run({ identityUsers: rows as IdentityUserRow[] });
      expect(checks(f)).toEqual(['IDENTITY_ROWS_MULTI_TENANT']);
      expect(f[0].tenants).toEqual([T1, T2]);
    });

    it('with no row under its own tenant, both the mismatch and every row are reported', () => {
      expect(checks(run({ identityUsers: [stray] }))).toEqual(['IDENTITY_TENANT_MISMATCH', 'ROLE_MISMATCH']);
    });

    it('--tenant narrows the report but still sees the other tenant', () => {
      const all = run({ identityUsers: [own, stray] });
      expect(forTenant(all, T2).map((x) => x.check)).toEqual(['IDENTITY_ROWS_MULTI_TENANT']);
      expect(forTenant(all, T1).map((x) => x.check)).toEqual(['IDENTITY_ROWS_MULTI_TENANT']);
      expect(forTenant(all, '33333333-3333-4333-8333-333333333333')).toEqual([]);
    });
  });

  it('a USER row whose user is not in the pool is a finding', () => {
    const f = run({ identityUsers: [row(), row({ userId: 'u-ghost', cognitoSub: 'sub-ghost', cognitoUsername: 'ghost' })] });
    expect(f).toEqual([expect.objectContaining({ check: 'IDENTITY_ROW_NOT_IN_POOL', tenantId: T1 })]);
  });

  it('login history under another tenant is a finding', () => {
    const f = run({
      loginHistory: [
        { tenantId: T1, userId: 'sub-alice' },
        { tenantId: T2, userId: 'sub-alice' },
      ],
    });
    expect(f).toEqual([expect.objectContaining({ check: 'LOGIN_HISTORY_OTHER_TENANT', tenants: [T1, T2] })]);
  });

  it('tier and tenant name are compared with METADATA (tier case-insensitively)', () => {
    expect(run({ metadata: [{ tenantId: T1, tier: 'basic', name: 'basic' }] })).toEqual([]);
    const f = run({ metadata: [{ tenantId: T1, tier: 'PREMIUM', name: 'other' }] });
    expect(checks(f)).toEqual(['TENANT_METADATA_MISMATCH']);
    expect(f[0].detail).toBe('tier BASIC vs PREMIUM; name basic vs other');
  });

  describe('CloudTrail', () => {
    it('a successful client-side write is a finding, filtered to this pool', () => {
      const events = [
        { eventName: 'UpdateUserAttributes', eventTime: '2026-10-01T00:00:00Z', sub: 'sub-alice', userPoolId: 'pool-1' },
        { eventName: 'UpdateUserAttributes', eventTime: '2026-10-02T00:00:00Z', userPoolId: 'other-pool' },
      ];
      expect(run({ events, userPoolId: 'pool-1' })).toEqual([
        expect.objectContaining({ check: 'CLIENT_ATTRIBUTE_WRITE', username: 'alice', tenants: [T1] }),
      ]);
    });

    it('a write carries the tenants of the pool user it acted on, so --tenant keeps it', () => {
      const bob = poolUser({ username: 'bob', sub: 'sub-bob', attrs: { sub: 'sub-bob', 'custom:tenantId': T2 }, groups: [T2] });
      const users = [poolUser(), bob];
      const identityUsers = [row(), row({ tenantId: T2, userId: 'u-bob', cognitoUsername: 'bob', cognitoSub: 'sub-bob' })];
      const events = [
        { eventName: 'UpdateUserAttributes', eventTime: '2026-10-01T00:00:00Z', sub: 'sub-alice' },
        { eventName: 'UpdateUserAttributes', eventTime: '2026-10-01T00:00:00Z', username: 'bob' },
        { eventName: 'UpdateUserAttributes', eventTime: '2026-10-01T00:00:00Z', username: 'ghost' },
      ];
      const all = compare({ users, identityUsers, events });
      expect(all.map((f) => [f.username, f.tenants])).toEqual([
        ['alice', [T1]],
        ['bob', [T2]],
        ['ghost', []],
      ]);
      expect(forTenant(all, T1).map((f) => f.username)).toEqual(['alice', 'ghost']);
    });

    it('--tenant keeps findings tied to no tenant', () => {
      const f = run({ users: [poolUser({ attrs: { 'custom:tenantId': '' }, groups: [] })], identityUsers: [] });
      const missing = f.filter((x) => x.check === 'MISSING_TENANT_ATTRIBUTE');
      expect(missing).toHaveLength(1);
      expect(forTenant(f, T2)).toEqual(expect.arrayContaining(missing));
    });

    it('a refused write is counted separately and does not fail the run', () => {
      const f = run({ events: [{ eventName: 'UpdateUserAttributes', eventTime: '2026-10-01T00:00:00Z', errorCode: 'NotAuthorizedException' }] });
      expect(checks(f)).toEqual(['CLIENT_ATTRIBUTE_WRITE_REFUSED']);
      expect(f.some(countsAsFinding)).toBe(false);
      expect(summarize(f).notes.CLIENT_ATTRIBUTE_WRITE_REFUSED).toBe(1);
    });

    it('a challenge response counts only when it names a custom attribute', () => {
      const plain = { eventName: 'RespondToAuthChallenge', writesCustomAttribute: false };
      const custom = { eventName: 'RespondToAuthChallenge', writesCustomAttribute: true };
      expect(run({ events: [plain] })).toEqual([]);
      expect(checks(run({ events: [custom] }))).toEqual(['CLIENT_ATTRIBUTE_WRITE']);
    });

    it('parseTrailEvents keeps client-side calls, their error code, and challenge attribute names', () => {
      const json = JSON.stringify({
        Events: [
          {
            EventName: 'UpdateUserAttributes',
            EventTime: '2026-10-01T00:00:00Z',
            CloudTrailEvent: JSON.stringify({ additionalEventData: { sub: 'sub-alice', userPoolId: 'pool-1' } }),
          },
          {
            EventName: 'UpdateUserAttributes',
            EventTime: '2026-10-02T00:00:00Z',
            CloudTrailEvent: JSON.stringify({ errorCode: 'NotAuthorizedException' }),
          },
          { EventName: 'AdminUpdateUserAttributes', EventTime: '2026-10-01T00:00:00Z' },
          { EventName: 'SignUp', EventTime: '2026-10-03T00:00:00Z', CloudTrailEvent: 'not json' },
          {
            EventName: 'RespondToAuthChallenge',
            EventTime: '2026-10-04T00:00:00Z',
            CloudTrailEvent: JSON.stringify({ requestParameters: { challengeResponses: { 'userAttributes.custom:userRole': 'HIDDEN' } } }),
          },
        ],
      });
      const events = parseTrailEvents(json);
      expect(events.map((e) => [e.eventName, e.errorCode, e.writesCustomAttribute])).toEqual([
        ['UpdateUserAttributes', undefined, undefined],
        ['UpdateUserAttributes', 'NotAuthorizedException', undefined],
        ['SignUp', undefined, undefined],
        ['RespondToAuthChallenge', undefined, true],
      ]);
    });

    it('a write is classified by the attribute names CloudTrail shows', () => {
      const e = (attributeNames?: string[], errorCode?: string) => ({ eventName: 'UpdateUserAttributes', attributeNames, errorCode });
      expect(writeCheck(e(['email']))).toBe('CLIENT_EMAIL_CHANGE');
      expect(writeCheck(e(['name', 'email']))).toBe('CLIENT_STANDARD_ATTRIBUTE_WRITE');
      expect(writeCheck(e(['email', 'custom:userRole']))).toBe('CLIENT_ATTRIBUTE_WRITE');
      expect(writeCheck(e(undefined))).toBe('CLIENT_ATTRIBUTE_WRITE');
      expect(writeCheck(e(['custom:tenantId'], 'NotAuthorizedException'))).toBe('CLIENT_ATTRIBUTE_WRITE_REFUSED');
      const f = run({ events: [e(['email'])] });
      expect(checks(f)).toEqual(['CLIENT_EMAIL_CHANGE']);
      expect(f.some(countsAsFinding)).toBe(false);
    });

    it('parseTrailEvents reads attribute names in either recorded shape, never values', () => {
      const ev = (userAttributes: unknown) => ({
        EventName: 'UpdateUserAttributes',
        EventTime: '2026-10-01T00:00:00Z',
        CloudTrailEvent: JSON.stringify({ requestParameters: { userAttributes } }),
      });
      const events = parseTrailEvents(
        JSON.stringify({
          Events: [
            ev([{ name: 'email', value: 'HIDDEN_DUE_TO_SECURITY_REASONS' }]),
            ev({ 'custom:userRole': 'HIDDEN' }),
            ev('HIDDEN_DUE_TO_SECURITY_REASONS'),
          ],
        }),
      );
      expect(events.map((x) => x.attributeNames)).toEqual([['email'], ['custom:userRole'], undefined]);
      expect(JSON.stringify(events)).not.toContain('HIDDEN');
    });

    it('--expect-event turns the runbook acceptance call into a note, within 10 minutes only', () => {
      const expected = [{ username: 'alice', at: '2026-11-14T10:00:00Z' }];
      const near = { eventName: 'UpdateUserAttributes', eventTime: '2026-11-14T10:04:00Z', username: 'alice', attributeNames: ['email'] };
      const far = { ...near, eventTime: '2026-11-14T11:00:00Z' };
      const other = { ...near, username: 'bob' };
      expect(run({ events: [near], expected }).map((f) => f.check)).toEqual(['EXPECTED_TEST_EVENT']);
      expect(run({ events: [far, other], expected }).map((f) => f.check)).toEqual(['CLIENT_EMAIL_CHANGE', 'CLIENT_EMAIL_CHANGE']);
    });

    it('--expect-event excuses a refused custom write but never a successful or unnamed one', () => {
      const expected = [{ username: 'alice', at: '2026-11-14T10:00:00Z' }];
      const base = { eventName: 'UpdateUserAttributes', eventTime: '2026-11-14T10:02:00Z', username: 'alice' };
      const refusedCustom = { ...base, attributeNames: ['custom:userRole'], errorCode: 'NotAuthorizedException' };
      const successfulCustom = { ...base, attributeNames: ['custom:userRole'] };
      const unnamed = { ...base };
      expect(run({ events: [refusedCustom], expected }).map((f) => f.check)).toEqual(['EXPECTED_TEST_EVENT']);
      const kept = run({ events: [successfulCustom, unnamed], expected });
      expect(kept.map((f) => f.check)).toEqual(['CLIENT_ATTRIBUTE_WRITE', 'CLIENT_ATTRIBUTE_WRITE']);
      expect(kept.every(countsAsFinding)).toBe(true);
    });

    it('parseExpected splits on the last @ so email usernames work', () => {
      expect(parseExpected('qa@example.test@2026-11-14T10:00:00Z,bob@2026-11-14T11:00:00Z')).toEqual([
        { username: 'qa@example.test', at: '2026-11-14T10:00:00Z' },
        { username: 'bob', at: '2026-11-14T11:00:00Z' },
      ]);
      expect(parseExpected(undefined)).toEqual([]);
      expect(() => parseExpected('nobody')).toThrow('--expect-event');
      expect(() => parseExpected('bob@not-a-time')).toThrow('--expect-event');
    });

    it('trailCoverage gives counts, refusals and the time span per event name', () => {
      const cov = trailCoverage({
        SignUp: [],
        UpdateUserAttributes: [
          { eventName: 'UpdateUserAttributes', eventTime: '2026-10-02T00:00:00Z', errorCode: 'X' },
          { eventName: 'UpdateUserAttributes', eventTime: '2026-09-01T00:00:00Z' },
        ],
      });
      expect(cov).toEqual([
        { eventName: 'SignUp', count: 0, refused: 0, earliest: undefined, latest: undefined },
        { eventName: 'UpdateUserAttributes', count: 2, refused: 1, earliest: '2026-09-01T00:00:00Z', latest: '2026-10-02T00:00:00Z' },
      ]);
    });

    it('inWindow drops events before --since', () => {
      const e = [
        { eventName: 'SignUp', eventTime: '2026-07-01T00:00:00Z' },
        { eventName: 'SignUp', eventTime: '2026-09-01T00:00:00Z' },
      ];
      expect(inWindow(e, '2026-08-01')).toEqual([e[1]]);
    });
  });

  it('summarize counts every check and note, zeros included', () => {
    const { findings, notes } = summarize(run({ users: [poolUser({ groups: [] })] }));
    expect(findings.NOT_IN_TENANT_GROUP).toBe(1);
    expect(Object.values(findings).reduce((a, b) => a + b, 0)).toBe(1);
    expect(Object.keys(findings)).toHaveLength(11);
    expect(Object.keys(notes)).toHaveLength(6);
  });

  it('tenantsNamed collects tenants by attribute, group and extra', () => {
    const a = poolUser();
    const b = poolUser({ username: 'bob', attrs: { 'custom:tenantId': T2 }, groups: [T2, 'admins'] });
    expect(tenantsNamed([a, b])).toEqual([T1, T2]);
    expect(tenantsNamed([a], [T2, undefined])).toEqual([T1, T2]);
  });

  it('redact strips user pool ids from error text', () => {
    expect(redact('ResourceNotFoundException: User pool ap-south-1_AbC123xyz does not exist')).toBe(
      'ResourceNotFoundException: User pool <pool> does not exist',
    );
  });

  it('redact strips ARNs and account ids from error text', () => {
    expect(redact('User: arn:aws:sts::123456789012:assumed-role/x is not authorized on 123456789012')).toBe(
      'User: arn:<redacted> is not authorized on <account>',
    );
  });

  describe('loaders (mock clients)', () => {
    const READ_COMMANDS = new Set(['ListUsersCommand', 'ListGroupsCommand', 'ListUsersInGroupCommand', 'QueryCommand']);

    function mockClient(responder: (name: string, input: any) => any) {
      const sent: string[] = [];
      return {
        sent,
        send: jest.fn(async (cmd: any) => {
          sent.push(cmd.constructor.name);
          return responder(cmd.constructor.name, cmd.input);
        }),
      };
    }

    it('loadPool follows every page of users, groups and members, and sends only read commands', async () => {
      const client = mockClient((name, input) => {
        if (name === 'ListUsersCommand') {
          return input.PaginationToken
            ? { Users: [{ Username: 'bob', Enabled: true, UserStatus: 'CONFIRMED', Attributes: [{ Name: 'sub', Value: 'sub-bob' }] }] }
            : {
                Users: [
                  {
                    Username: 'alice',
                    Enabled: false,
                    UserStatus: 'CONFIRMED',
                    UserCreateDate: new Date('2026-01-01T00:00:00Z'),
                    UserLastModifiedDate: new Date('2026-10-01T00:00:00Z'),
                    Attributes: [{ Name: 'sub', Value: 'sub-alice' }],
                  },
                ],
                PaginationToken: 'p2',
              };
        }
        if (name === 'ListGroupsCommand') return input.NextToken ? { Groups: [{ GroupName: T2 }] } : { Groups: [{ GroupName: T1 }], NextToken: 'g2' };
        if (name === 'ListUsersInGroupCommand') {
          if (input.GroupName === T1) return input.NextToken ? { Users: [{ Username: 'bob' }] } : { Users: [{ Username: 'alice' }], NextToken: 'm2' };
          return { Users: [{ Username: 'alice' }] };
        }
        throw new Error(`unexpected ${name}`);
      });
      const users = await loadPool(client, 'pool-1');
      expect(users.map((u) => [u.username, u.groups])).toEqual([
        ['alice', [T1, T2]],
        ['bob', [T1]],
      ]);
      expect(users[0]).toMatchObject({ enabled: false, createdAt: '2026-01-01T00:00:00.000Z', lastModifiedAt: '2026-10-01T00:00:00.000Z' });
      expect(client.sent.every((n) => READ_COMMANDS.has(n))).toBe(true);
    });

    it('loadIdentityRows pages each tenant, splits USER and LOGIN_HISTORY rows, reads METADATA, and only Queries', async () => {
      const client = mockClient((name, input) => {
        if (input.ExpressionAttributeValues[':m'] === 'METADATA') return { Items: [{ name: 'basic', tier: 'BASIC' }] };
        if (!input.ExclusiveStartKey) {
          return { Items: [{ entityType: 'USER', tenantId: input.ExpressionAttributeValues[':t'], userId: 'u1' }], LastEvaluatedKey: { k: 1 } };
        }
        return { Items: [{ entityType: 'LOGIN_HISTORY', tenantId: input.ExpressionAttributeValues[':t'], userId: 'sub-1' }] };
      });
      const rows = await loadIdentityRows(client, 'tbl', [T1, T2]);
      expect(rows.users).toHaveLength(2);
      expect(rows.loginHistory).toHaveLength(2);
      expect(rows.metadata).toEqual([
        { tenantId: T1, name: 'basic', tier: 'BASIC' },
        { tenantId: T2, name: 'basic', tier: 'BASIC' },
      ]);
      expect(new Set(client.sent)).toEqual(new Set(['QueryCommand']));
    });
  });

  describe('parseArgs', () => {
    const NOW = new Date('2026-11-13T00:00:00Z');
    const base = ['--user-pool-id', 'p', '--region', 'r', '--identity-table', 't', '--since', '2026-09-01'];
    const allFiles = 'UpdateUserAttributes=a.json,SignUp=b.json,RespondToAuthChallenge=c.json';

    it('requires the trail for every event name, or an explicit skip', () => {
      expect(() => parseArgs(base, {}, NOW)).toThrow('--trail-events');
      expect(parseArgs([...base, '--skip-trail'], {}, NOW).skipTrail).toBe(true);
      expect(parseArgs([...base, '--trail-events', allFiles], {}, NOW).trailFiles).toEqual({
        UpdateUserAttributes: 'a.json',
        SignUp: 'b.json',
        RespondToAuthChallenge: 'c.json',
      });
      expect(() => parseArgs([...base, '--trail-events', 'UpdateUserAttributes=a.json'], {}, NOW)).toThrow('SignUp, RespondToAuthChallenge');
      expect(() => parseArgs([...base, '--trail-events', 'a.json'], {}, NOW)).toThrow('<EventName>=<file>');
      expect(() => parseArgs([...base, '--trail-events', allFiles, '--skip-trail'], {}, NOW)).toThrow('not both');
    });

    it('refuses a --since older than LookupEvents keeps, unless another source is declared', () => {
      const old = ['--user-pool-id', 'p', '--region', 'r', '--identity-table', 't', '--since', '2026-07-01'];
      expect(() => parseArgs([...old, '--trail-events', allFiles], {}, NOW)).toThrow('LookupEvents covers 90');
      expect(parseArgs([...old, '--trail-events', allFiles, '--trail-source', 'lake'], {}, NOW).trailSource).toBe('lake');
      expect(() => parseArgs([...old, '--trail-events', allFiles, '--trail-source', 'ftp'], {}, NOW)).toThrow('--trail-source');
    });

    it('defaults --out to the private deploy-log directory', () => {
      expect(parseArgs([...base, '--skip-trail'], {}, NOW).out).toBe('/tmp/edforge-deploys');
      expect(parseArgs([...base, '--skip-trail'], { EDFORGE_DEPLOY_LOG_DIR: '/x' }, NOW).out).toBe('/x');
    });

    it('validates --since and the required flags', () => {
      expect(() => parseArgs(['--region', 'r'], {}, NOW)).toThrow('--user-pool-id');
      expect(() => parseArgs([...base.slice(0, 6), '--since', 'soon', '--skip-trail'], {}, NOW)).toThrow('--since');
    });
  });
});
