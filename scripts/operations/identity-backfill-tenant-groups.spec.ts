/**
 * FIN-1.7 tenant-group backfill — the plan over fixture users, pool reading
 * with pagination, apply/undo against a fake Cognito client. No AWS calls.
 * Run via: `npm run test:scripts`
 */
import {
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  ListGroupsCommand,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  applyPlan,
  loadIdentityTenants,
  loadPool,
  parseArgs,
  planBackfill,
  readUsersFile,
  undoRun,
  type CognitoLike,
  type DocClientLike,
  type PoolUser,
} from './identity-backfill-tenant-groups';

const T1 = 'tenant-1';
const T2 = 'tenant-2';

const users: PoolUser[] = [
  { username: 'in-group', tenantId: T1, groups: [T1], identityTenantIds: [T1] },
  { username: 'missing', tenantId: T1, groups: [], identityTenantIds: [T1] },
  { username: 'other-group-only', tenantId: T1, groups: [T2], identityTenantIds: [T1] },
  { username: 'no-claim', groups: [] },
  { username: 'blank-claim', tenantId: '  ', groups: [] },
  { username: 'no-such-group', tenantId: 'tenant-gone', groups: [], identityTenantIds: ['tenant-gone'] },
  { username: 't2-missing', tenantId: T2, groups: [], identityTenantIds: [T2] },
  { username: 'claim-not-in-identity', tenantId: T1, groups: [], identityTenantIds: [T2] },
  { username: 'unchecked', tenantId: T1, groups: [] },
];

describe('planBackfill', () => {
  it('adds only users whose tenant group exists and who are not in it', () => {
    const plan = planBackfill(users, new Set([T1, T2]));
    expect(plan.add).toEqual([
      { username: 'missing', group: T1 },
      { username: 'other-group-only', group: T1 },
      { username: 't2-missing', group: T2 },
    ]);
    expect(plan.skipped).toEqual([
      { username: 'in-group', reason: 'already-member' },
      { username: 'no-claim', reason: 'no-tenant-claim' },
      { username: 'blank-claim', reason: 'no-tenant-claim' },
      { username: 'no-such-group', reason: 'tenant-group-missing' },
      { username: 'claim-not-in-identity', reason: 'identity-mismatch' },
      { username: 'unchecked', reason: 'identity-unchecked' },
    ]);
  });

  it('never adds a membership the identity table does not confirm', () => {
    const plan = planBackfill(users, new Set([T1, T2]));
    const added = new Set(plan.add.map((m) => m.username));
    for (const u of users) {
      if (added.has(u.username)) expect(u.identityTenantIds).toContain(u.tenantId);
    }
  });

  it('--tenant limits the plan to one tenant', () => {
    const plan = planBackfill(users, new Set([T1, T2]), T2);
    expect(plan.add).toEqual([{ username: 't2-missing', group: T2 }]);
    expect(plan.skipped.filter((s) => s.reason === 'other-tenant').map((s) => s.username)).toEqual([
      'in-group',
      'missing',
      'other-group-only',
      'no-such-group',
      'claim-not-in-identity',
      'unchecked',
    ]);
  });

  it('never removes a membership: a user in an extra group keeps it', () => {
    const plan = planBackfill([{ username: 'u', tenantId: T1, groups: [T1, 'extra'], identityTenantIds: [T1] }], new Set([T1, 'extra']));
    expect(plan.add).toEqual([]);
  });
});

describe('parseArgs', () => {
  it('is a dry run by default and logs outside the repo', () => {
    const pool = ['--user-pool-id', 'p', '--region', 'r', '--identity-table', 't'];
    expect(parseArgs(pool, {})).toMatchObject({
      apply: false,
      undo: undefined,
      identityTable: 't',
      logDir: '/tmp/edforge-deploys',
    });
    expect(parseArgs(pool, { EDFORGE_DEPLOY_LOG_DIR: '/private' }).logDir).toBe('/private');
  });

  it('refuses ambiguous or incomplete runs', () => {
    expect(() => parseArgs([], {})).toThrow('--user-pool-id');
    expect(() => parseArgs(['--user-pool-id', 'p', '--region', 'r'], {})).toThrow('--identity-table');
    expect(() => parseArgs(['--user-pool-id', 'p', '--region', 'r', '--apply'], {})).toThrow('--identity-table');
    expect(parseArgs(['--user-pool-id', 'p', '--region', 'r', '--undo', 'x.json'], {}).undo).toBe('x.json');
    expect(() => parseArgs(['--user-pool-id', 'p', '--region', 'r', '--apply', '--undo', 'x.json'], {})).toThrow('not both');
    expect(() => parseArgs(['--users-file', 'u.json', '--apply'], {})).toThrow('dry runs only');
    expect(parseArgs(['--users-file', 'u.json'], {}).usersFile).toBe('u.json');
  });
});

describe('readUsersFile', () => {
  it('reads a local list and rejects malformed entries', () => {
    expect(readUsersFile(JSON.stringify([{ username: 'a', tenantId: T1 }])).users).toEqual([
      { username: 'a', sub: undefined, email: undefined, tenantId: T1, groups: [], identityTenantIds: undefined },
    ]);
    expect(() => readUsersFile('{}')).toThrow('array');
    expect(() => readUsersFile('[{"tenantId":"x"}]')).toThrow('no username');
  });

  it('takes the groups from memberships, never from the users\' own claims, so a missing group is reported', () => {
    const file = JSON.stringify([
      { username: 'a', tenantId: T1, groups: [T1], identityTenantIds: [T1] },
      { username: 'b', tenantId: 'tenant-gone', groups: [], identityTenantIds: ['tenant-gone'] },
    ]);
    const { users: list, groups } = readUsersFile(file);
    expect([...groups]).toEqual([T1]);
    expect(planBackfill(list, groups).skipped).toContainEqual({ username: 'b', reason: 'tenant-group-missing' });
  });

  it('accepts { groups, users } with the pool\'s group list', () => {
    const file = JSON.stringify({ groups: [T1, T2], users: [{ username: 'a', tenantId: T2, groups: [], identityTenantIds: [T2] }] });
    const { users: list, groups } = readUsersFile(file);
    expect([...groups]).toEqual([T1, T2]);
    expect(planBackfill(list, groups).add).toEqual([{ username: 'a', group: T2 }]);
  });
});

/** A fake identity table: USER rows by email, answered one per page. */
function fakeIdentity(rows: Array<Record<string, unknown>>, fail = false) {
  const calls: any[] = [];
  const doc: DocClientLike = {
    async send(cmd: any) {
      if (!(cmd instanceof QueryCommand)) throw new Error('unexpected command');
      calls.push(cmd.input);
      if (fail) throw new Error('throttled');
      const pk = cmd.input.ExpressionAttributeValues[':pk'];
      const matching = rows.filter((r) => r.gsi1pk === pk);
      const i = (cmd.input.ExclusiveStartKey?.i as number) ?? 0;
      return { Items: matching.slice(i, i + 1), LastEvaluatedKey: i + 1 < matching.length ? { i: i + 1 } : undefined };
    },
  };
  return { doc, calls };
}

describe('loadIdentityTenants', () => {
  const row = (email: string, tenantId: string, userId: string, entityType = 'USER') => ({
    gsi1pk: `EMAIL#${email}`,
    gsi1sk: `TENANT#${tenantId}`,
    entityType,
    tenantId,
    userId,
  });

  it('lists the tenants holding a USER row for this sub, across pages, by lower-cased email', async () => {
    const { doc, calls } = fakeIdentity([row('a@x.org', T1, 'sub-a'), row('a@x.org', T2, 'sub-a'), row('a@x.org', 'tenant-3', 'sub-other')]);
    const list: PoolUser[] = [{ username: 'a', sub: 'sub-a', email: 'A@x.org', tenantId: T1, groups: [] }];
    await loadIdentityTenants(doc, 'edforge-identity-basic', list);
    expect(list[0].identityTenantIds).toEqual([T1, T2]);
    expect(calls[0]).toMatchObject({ TableName: 'edforge-identity-basic', IndexName: 'GSI1' });
    expect(calls).toHaveLength(3);
  });

  it('a row for the same email but another user (reused address) does not confirm the claim', async () => {
    const { doc } = fakeIdentity([row('a@x.org', T1, 'sub-previous-owner')]);
    const list: PoolUser[] = [{ username: 'a', sub: 'sub-a', email: 'a@x.org', tenantId: T1, groups: [] }];
    await loadIdentityTenants(doc, 't', list);
    expect(list[0].identityTenantIds).toEqual([]);
    expect(planBackfill(list, new Set([T1])).skipped).toEqual([{ username: 'a', reason: 'identity-mismatch' }]);
  });

  it('ignores rows that are not USER rows', async () => {
    const { doc } = fakeIdentity([row('a@x.org', T1, 'sub-a', 'USER_PREFERENCES')]);
    const list: PoolUser[] = [{ username: 'a', sub: 'sub-a', email: 'a@x.org', tenantId: T1, groups: [] }];
    await loadIdentityTenants(doc, 't', list);
    expect(list[0].identityTenantIds).toEqual([]);
  });

  it('leaves a user unchecked when it has no sub or email, or when the lookup fails', async () => {
    const noEmail: PoolUser = { username: 'n', sub: 'sub-n', tenantId: T1, groups: [] };
    const { doc } = fakeIdentity([], true);
    const failing: PoolUser = { username: 'f', sub: 'sub-f', email: 'f@x.org', tenantId: T1, groups: [] };
    await loadIdentityTenants(doc, 't', [noEmail, failing]);
    expect(noEmail.identityTenantIds).toBeUndefined();
    expect(failing.identityTenantIds).toBeUndefined();
    expect(planBackfill([noEmail, failing], new Set([T1])).add).toEqual([]);
  });
});

/** A fake pool: answers the list calls in pages of one, records writes. */
function fakePool(pool: { groups: Record<string, string[]>; users: Array<{ username: string; tenantId?: string }> }, failOn?: string) {
  const writes: Array<{ op: string; username: string; group: string }> = [];
  const page = <T>(items: T[], token: string | undefined) => {
    const i = token ? Number(token) : 0;
    return { items: items.slice(i, i + 1), next: i + 1 < items.length ? String(i + 1) : undefined };
  };
  const cognito: CognitoLike = {
    async send(cmd: any) {
      const input = cmd.input;
      if (cmd instanceof ListGroupsCommand) {
        const p = page(Object.keys(pool.groups), input.NextToken);
        return { Groups: p.items.map((GroupName) => ({ GroupName })), NextToken: p.next };
      }
      if (cmd instanceof ListUsersInGroupCommand) {
        const p = page(pool.groups[input.GroupName] ?? [], input.NextToken);
        return { Users: p.items.map((Username) => ({ Username })), NextToken: p.next };
      }
      if (cmd instanceof ListUsersCommand) {
        const p = page(pool.users, input.PaginationToken);
        return {
          Users: p.items.map((u) => ({
            Username: u.username,
            Attributes: [
              { Name: 'sub', Value: `sub-${u.username}` },
              { Name: 'email', Value: `${u.username}@x.org` },
              ...(u.tenantId ? [{ Name: 'custom:tenantId', Value: u.tenantId }] : []),
            ],
          })),
          PaginationToken: p.next,
        };
      }
      if (cmd instanceof AdminAddUserToGroupCommand || cmd instanceof AdminRemoveUserFromGroupCommand) {
        if (failOn === input.Username) throw new Error('throttled');
        writes.push({ op: cmd instanceof AdminAddUserToGroupCommand ? 'add' : 'remove', username: input.Username, group: input.GroupName });
        return {};
      }
      throw new Error(`unexpected command ${cmd.constructor.name}`);
    },
  };
  return { cognito, writes };
}

describe('loadPool', () => {
  it('follows every page and joins group membership to users', async () => {
    const { cognito } = fakePool({
      groups: { [T1]: ['a', 'b'], [T2]: ['c'] },
      users: [{ username: 'a', tenantId: T1 }, { username: 'b', tenantId: T1 }, { username: 'c', tenantId: T1 }, { username: 'd' }],
    });
    const { users: loaded, groups } = await loadPool(cognito, 'pool-1');
    expect([...groups]).toEqual([T1, T2]);
    const u = (username: string, tenantId: string | undefined, g: string[]) => ({
      username, sub: `sub-${username}`, email: `${username}@x.org`, tenantId, groups: g,
    });
    expect(loaded).toEqual([u('a', T1, [T1]), u('b', T1, [T1]), u('c', T1, [T2]), u('d', undefined, [])]);
    // Unchecked until the identity table confirms the claims.
    expect(planBackfill(loaded, groups).add).toEqual([]);
    const { doc } = fakeIdentity([{ gsi1pk: 'EMAIL#c@x.org', entityType: 'USER', tenantId: T1, userId: 'sub-c' }]);
    await loadIdentityTenants(doc, 't', loaded);
    expect(planBackfill(loaded, groups).add).toEqual([{ username: 'c', group: T1 }]);
  });
});

describe('applyPlan / undoRun', () => {
  it('records each addition as it happens and stops at the first failure', async () => {
    const { cognito, writes } = fakePool({ groups: {}, users: [] }, 'u2');
    const logged: string[] = [];
    await expect(
      applyPlan(cognito, 'pool-1', [{ username: 'u1', group: T1 }, { username: 'u2', group: T1 }, { username: 'u3', group: T1 }], (m) =>
        logged.push(m.username),
      ),
    ).rejects.toThrow('throttled');
    expect(logged).toEqual(['u1']);
    expect(writes).toEqual([{ op: 'add', username: 'u1', group: T1 }]);
  });

  it('undo removes exactly the memberships in the run log, and only on the same pool', async () => {
    const { cognito, writes } = fakePool({ groups: {}, users: [] });
    const log = { runId: 'r1', userPoolId: 'pool-1', startedAt: '', added: [{ username: 'u1', group: T1 }] };
    await expect(undoRun(cognito, log, 'pool-2')).rejects.toThrow('pool-1');
    expect(await undoRun(cognito, log, 'pool-1')).toEqual([{ username: 'u1', group: T1 }]);
    expect(writes).toEqual([{ op: 'remove', username: 'u1', group: T1 }]);
  });
});
