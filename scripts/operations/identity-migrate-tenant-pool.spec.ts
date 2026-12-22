import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseArgs, planMigration, readState, run, statePath, type Facts } from './identity-migrate-tenant-pool';

const T = 'tenant-a';
const ready: Facts = { usersInSharedPool: 3, usersWithoutStableId: 0, triggerArn: 'arn:fn' };

describe('#1785 pilot migration script', () => {
  it('is a dry run unless a mode and the repeated tenant id are given', () => {
    expect(parseArgs(['--tenant', T, '--region', 'r']).mode).toBe('dry-run');
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply'])).toThrow('--confirm-tenant');
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply', '--confirm-tenant', 'tenant-b'])).toThrow('--confirm-tenant');
    expect(parseArgs(['--tenant', T, '--region', 'r', '--apply', '--confirm-tenant', T]).mode).toBe('apply');
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply', '--publish', '--confirm-tenant', T])).toThrow('at most one');
  });

  it('blocks on users without a stable id, a missing trigger, or a pool it did not make', () => {
    expect(planMigration('apply', { ...ready, usersWithoutStableId: 2 }, { tenantId: T }).blockers[0]).toMatch(/2 user\(s\) have no custom:edforgeUserId/);
    expect(planMigration('apply', { ...ready, triggerArn: undefined }, { tenantId: T }).blockers[0]).toMatch(/not deployed/);
    const foreign = { ...ready, ownPool: { userPoolId: 'p', appClientId: 'c', published: false, hasTrigger: false } };
    expect(planMigration('publish', foreign, { tenantId: T }).blockers[0]).toMatch(/not made by this script/);
  });

  it('plans apply, then publish, then nothing; rollback only withdraws a published pool and is never blocked', () => {
    expect(planMigration('dry-run', ready, { tenantId: T }).steps).toEqual(['create the tenant pool and app client with the migration trigger']);
    const created = { ...ready, ownPool: { userPoolId: 'p', appClientId: 'c', published: false, hasTrigger: true } };
    expect(planMigration('dry-run', created, { tenantId: T }).steps).toEqual(['publish the pool at its tenant-idp parameter (cutover)']);
    expect(planMigration('apply', created, { tenantId: T }).steps).toEqual([]);
    expect(planMigration('publish', ready, { tenantId: T }).blockers).toContain('no tenant pool yet: run --apply first');
    const published = { ...created, usersWithoutStableId: 5, ownPool: { ...created.ownPool, published: true } };
    expect(planMigration('rollback', published, { tenantId: T })).toEqual({ blockers: [], steps: ['withdraw the pool from its tenant-idp parameter'] });
  });

  describe('run (fake AWS)', () => {
    let dir: string;
    beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'))));
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    function clients() {
      let param: string | undefined;
      const calls: string[] = [];
      const cognito = {
        send: async (c: any) => {
          const n = c.constructor.name;
          calls.push(n);
          if (n === 'ListUsersInGroupCommand') return { Users: [{ Attributes: [{ Name: 'custom:edforgeUserId', Value: 's1' }] }] };
          if (n === 'ListUserPoolsCommand') return { UserPools: [] };
          if (n === 'DescribeUserPoolCommand') {
            return c.input.UserPoolId === 'shared' ? { UserPool: { SchemaAttributes: [] } } : { UserPool: { LambdaConfig: { UserMigration: 'arn:fn' } } };
          }
          if (n === 'CreateUserPoolCommand') {
            expect(c.input.LambdaConfig).toEqual({ UserMigration: 'arn:fn' });
            return { UserPool: { Id: 'own' } };
          }
          if (n === 'GetUserPoolMfaConfigCommand') return { MfaConfiguration: 'OFF' };
          if (n === 'ListUserPoolClientsCommand') return { UserPoolClients: [] };
          if (n === 'DescribeUserPoolClientCommand') return { UserPoolClient: {} };
          if (n === 'CreateUserPoolClientCommand') return { UserPoolClient: { ClientId: 'own-client' } };
          return {};
        },
      };
      const ssm = {
        send: async (c: any) => {
          const n = c.constructor.name;
          calls.push(n);
          if (n === 'GetParameterCommand') {
            if (!param) throw Object.assign(new Error('x'), { name: 'ParameterNotFound' });
            return { Parameter: { Value: param } };
          }
          if (n === 'PutParameterCommand') param = c.input.Value;
          if (n === 'DeleteParameterCommand') param = undefined;
          return {};
        },
      };
      const lambda = { send: async () => ({ Configuration: { FunctionArn: 'arn:fn' } }) };
      const cfn = { send: async () => ({ Stacks: [{ Outputs: [{ OutputKey: 'TenantUserpoolId', OutputValue: 'shared' }, { OutputKey: 'UserPoolClientId', OutputValue: 'shared-client' }] }] }) };
      return { c: { cognito, ssm, lambda, cfn }, calls, param: () => param };
    }

    it('apply creates without publishing, publish publishes, rollback withdraws; the state file resumes each step', async () => {
      const f = clients();
      const base = { tenantId: T, region: 'r', tenantStack: 's', logDir: dir };
      const lines: string[] = [];
      expect(await run({ ...base, mode: 'dry-run' }, f.c, (l) => lines.push(l))).toBe(2);
      expect(f.calls).not.toContain('CreateUserPoolCommand');

      expect(await run({ ...base, mode: 'apply' }, f.c, () => undefined)).toBe(0);
      expect(f.param()).toBeUndefined();
      expect(readState(statePath(dir, T), T).created).toMatchObject({ userPoolId: 'own', appClientId: 'own-client' });
      expect(fs.statSync(statePath(dir, T)).mode & 0o777).toBe(0o600);
      expect(await run({ ...base, mode: 'apply' }, f.c, () => undefined)).toBe(0);
      expect(f.calls.filter((n) => n === 'CreateUserPoolCommand')).toHaveLength(1);

      expect(await run({ ...base, mode: 'publish' }, f.c, () => undefined)).toBe(0);
      expect(JSON.parse(f.param()!)).toEqual({ userPoolId: 'own', appClientId: 'own-client', tenantId: T, migrating: true });

      expect(await run({ ...base, mode: 'rollback' }, f.c, () => undefined)).toBe(0);
      expect(f.param()).toBeUndefined();
      expect(readState(statePath(dir, T), T).rolledBack).toBeDefined();
    });
  });
});
