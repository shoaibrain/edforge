/**
 * #1732 tenant-name backfill: the plan over fixture logins, pool paging,
 * apply and undo against a fake Cognito client. No AWS calls.
 * Run via: `npm run test:scripts`
 */
import {
  AdminDeleteUserAttributesCommand,
  AdminUpdateUserAttributesCommand,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  applyPlan,
  loadLogins,
  parseArgs,
  planTenantName,
  readTenantName,
  summarize,
  undoRun,
  type PoolLogin,
} from './identity-backfill-tenant-name';

const T1 = 'tenant-1';
const NAME = 'dev-school';

const logins: PoolLogin[] = [
  { username: 'missing', tenantId: T1 },
  { username: 'blank', tenantId: T1, tenantName: ' ' },
  { username: 'has-it', tenantId: T1, tenantName: NAME },
  { username: 'other-name', tenantId: T1, tenantName: 'something-else' },
  { username: 'other-tenant', tenantId: 'tenant-2' },
  { username: 'no-claim' },
];

describe('planTenantName', () => {
  it('sets the name only on this tenant\'s logins that lack it; a different name is reported, never overwritten', () => {
    const plan = planTenantName(logins, T1, NAME);
    expect(plan.set).toEqual(['missing', 'blank']);
    expect(summarize(plan)).toEqual({ toSet: 2, 'already-set': 1, 'different-name': 1 });
    expect(plan.skipped.find((s) => s.username === 'other-tenant')!.reason).toBe('other-tenant');
    expect(plan.skipped.find((s) => s.username === 'no-claim')!.reason).toBe('other-tenant');
  });
});

describe('parseArgs', () => {
  const base = ['--user-pool-id', 'p', '--region', 'r', '--identity-table', 't', '--tenant', T1];
  it('is a dry run by default, one tenant required', () => {
    expect(parseArgs(base, {})).toMatchObject({ apply: false, tenant: T1, logDir: '/tmp/edforge-deploys' });
    expect(() => parseArgs(base.slice(0, 6), {})).toThrow('--tenant is required');
  });
  it('refuses --apply with --undo, and a flag with no value', () => {
    expect(() => parseArgs([...base, '--apply', '--undo', 'x.json'], {})).toThrow('cannot be combined');
    expect(() => parseArgs([...base.slice(0, 6), '--tenant', '--apply'], {})).toThrow('--tenant needs a value');
  });
});

describe('pool and table reads', () => {
  it('reads every page of the pool', async () => {
    const send = jest.fn(async (cmd: unknown) => {
      const token = (cmd as ListUsersCommand).input.PaginationToken;
      return token
        ? { Users: [{ Username: 'b', Attributes: [{ Name: 'custom:tenantId', Value: T1 }, { Name: 'custom:tenantName', Value: NAME }] }] }
        : { Users: [{ Username: 'a', Attributes: [{ Name: 'custom:tenantId', Value: T1 }] }], PaginationToken: 'next' };
    });
    expect(await loadLogins({ send }, 'pool')).toEqual([
      { username: 'a', tenantId: T1, tenantName: undefined },
      { username: 'b', tenantId: T1, tenantName: NAME },
    ]);
  });

  it('reads the METADATA name, and refuses a tenant without one', async () => {
    const send = jest.fn(async (cmd: unknown) => {
      expect((cmd as GetCommand).input.Key).toEqual({ tenantId: T1, entityKey: 'METADATA' });
      return { Item: { name: NAME } };
    });
    expect(await readTenantName({ send }, 'tbl', T1)).toBe(NAME);
    await expect(readTenantName({ send: async () => ({}) }, 'tbl', T1)).rejects.toThrow('no METADATA row');
  });
});

describe('apply and undo', () => {
  it('apply sets the attribute per planned login; undo removes only what that run set and still holds its value', async () => {
    const send = jest.fn().mockResolvedValue({});
    const done: string[] = [];
    await applyPlan({ send }, 'pool', ['a', 'b'], NAME, (u) => done.push(u));
    expect(done).toEqual(['a', 'b']);
    expect(send.mock.calls[0][0]).toBeInstanceOf(AdminUpdateUserAttributesCommand);
    expect(send.mock.calls[0][0].input.UserAttributes).toEqual([{ Name: 'custom:tenantName', Value: NAME }]);

    send.mockClear();
    const log = { runId: 'r', userPoolId: 'pool', tenantId: T1, startedAt: 'x', set: ['a', 'b'] };
    const current = [{ username: 'a', tenantId: T1, tenantName: NAME }, { username: 'b', tenantId: T1, tenantName: 'renamed' }];
    expect(await undoRun({ send }, log, 'pool', T1, current, NAME)).toEqual(['a']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(AdminDeleteUserAttributesCommand);
    await expect(undoRun({ send }, log, 'other-pool', T1, current, NAME)).rejects.toThrow('another pool or tenant');
  });
});
