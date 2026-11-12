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
import {
  applyPlan,
  loadPool,
  parseArgs,
  planBackfill,
  readUsersFile,
  undoRun,
  type CognitoLike,
  type PoolUser,
} from './identity-backfill-tenant-groups';

const T1 = 'tenant-1';
const T2 = 'tenant-2';

const users: PoolUser[] = [
  { username: 'in-group', tenantId: T1, groups: [T1] },
  { username: 'missing', tenantId: T1, groups: [] },
  { username: 'other-group-only', tenantId: T1, groups: [T2] },
  { username: 'no-claim', groups: [] },
  { username: 'blank-claim', tenantId: '  ', groups: [] },
  { username: 'no-such-group', tenantId: 'tenant-gone', groups: [] },
  { username: 't2-missing', tenantId: T2, groups: [] },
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
    ]);
  });

  it('--tenant limits the plan to one tenant', () => {
    const plan = planBackfill(users, new Set([T1, T2]), T2);
    expect(plan.add).toEqual([{ username: 't2-missing', group: T2 }]);
    expect(plan.skipped.filter((s) => s.reason === 'other-tenant').map((s) => s.username)).toEqual([
      'in-group',
      'missing',
      'other-group-only',
      'no-such-group',
    ]);
  });

  it('never removes a membership: a user in an extra group keeps it', () => {
    const plan = planBackfill([{ username: 'u', tenantId: T1, groups: [T1, 'extra'] }], new Set([T1, 'extra']));
    expect(plan.add).toEqual([]);
  });
});

describe('parseArgs', () => {
  it('is a dry run by default and logs outside the repo', () => {
    expect(parseArgs(['--user-pool-id', 'p', '--region', 'r'], {})).toMatchObject({
      apply: false,
      undo: undefined,
      logDir: '/tmp/edforge-deploys',
    });
    expect(parseArgs(['--user-pool-id', 'p', '--region', 'r'], { EDFORGE_DEPLOY_LOG_DIR: '/private' }).logDir).toBe('/private');
  });

  it('refuses ambiguous or incomplete runs', () => {
    expect(() => parseArgs([], {})).toThrow('--user-pool-id');
    expect(() => parseArgs(['--user-pool-id', 'p', '--region', 'r', '--apply', '--undo', 'x.json'], {})).toThrow('not both');
    expect(() => parseArgs(['--users-file', 'u.json', '--apply'], {})).toThrow('dry runs only');
    expect(parseArgs(['--users-file', 'u.json'], {}).usersFile).toBe('u.json');
  });
});

describe('readUsersFile', () => {
  it('reads a local list and rejects malformed entries', () => {
    expect(readUsersFile(JSON.stringify([{ username: 'a', tenantId: T1 }]))).toEqual([{ username: 'a', tenantId: T1, groups: [] }]);
    expect(() => readUsersFile('{}')).toThrow('array');
    expect(() => readUsersFile('[{"tenantId":"x"}]')).toThrow('no username');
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
            Attributes: u.tenantId ? [{ Name: 'email', Value: 'x' }, { Name: 'custom:tenantId', Value: u.tenantId }] : [],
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
    expect(loaded).toEqual([
      { username: 'a', tenantId: T1, groups: [T1] },
      { username: 'b', tenantId: T1, groups: [T1] },
      { username: 'c', tenantId: T1, groups: [T2] },
      { username: 'd', tenantId: undefined, groups: [] },
    ]);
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
