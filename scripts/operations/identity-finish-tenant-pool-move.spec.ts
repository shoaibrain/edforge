import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseArgs, planFinish, readState, run, statePath, unknownPassword, type Facts } from './identity-finish-tenant-pool-move';

const T = 'tenant-a';
const empty = { tenantId: T, created: [], grouped: [], disabled: [] };
const user = (stable = 'sid') => ({ 'custom:tenantId': T, sub: 'old-sub', email: 'u@example.test', 'custom:edforgeUserId': stable });

function facts(over: Partial<Facts> = {}): Facts {
  return {
    shared: new Map([['moved', user()], ['never', user()]]),
    sharedDisabled: new Set(),
    foreign: 0,
    tenantPoolUsers: new Set(['moved']),
    tenantGroupMembers: new Set(),
    tenantGroupExists: true,
    ...over,
  };
}

describe('#1785 finish a tenant pool move', () => {
  it('is a dry run unless a mode and the repeated tenant id are given', () => {
    expect(parseArgs(['--tenant', T, '--region', 'r']).mode).toBe('dry-run');
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply'])).toThrow('--confirm-tenant');
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--undo', '--confirm-tenant', 'tenant-b'])).toThrow('--confirm-tenant');
    expect(parseArgs(['--tenant', T, '--region', 'r', '--retire-shared', '--confirm-tenant', T]).mode).toBe('retire-shared');
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply', '--undo', '--confirm-tenant', T])).toThrow('at most one');
  });

  it('plans to create only users not yet moved, and to group every moved user', () => {
    const plan = planFinish('apply', facts(), empty);
    expect(plan).toEqual({ blockers: [], toCreate: ['never'], toGroup: ['moved', 'never'], toDisable: [] });
  });

  it('blocks on a foreign user, a user to move without a stable id, and retiring before everyone moved', () => {
    expect(planFinish('apply', facts({ foreign: 1 }), empty).blockers[0]).toMatch(/another tenant/);
    expect(planFinish('apply', facts({ shared: new Map([['never', user('')]]) }), empty).blockers[0]).toMatch(/custom:edforgeUserId/);
    expect(planFinish('retire-shared', facts(), empty).blockers[0]).toMatch(/run --apply first/);
    const all = facts({ tenantPoolUsers: new Set(['moved', 'never']) });
    expect(planFinish('retire-shared', all, { ...empty, disabled: ['moved'] }).toDisable).toEqual(['never']);
  });

  it('makes a password no one knows that meets the pool policy', () => {
    const p = unknownPassword();
    expect(p).toMatch(/[A-Z]/);
    expect(p).toMatch(/[a-z]/);
    expect(p).toMatch(/[0-9]/);
    expect(p).toMatch(/[^A-Za-z0-9]/);
    expect(p.length).toBeGreaterThanOrEqual(32);
    expect(unknownPassword()).not.toBe(p);
  });

  describe('run (fake AWS)', () => {
    let dir: string;
    beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-'))));
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    function world() {
      const tenantPool = new Map<string, { attrs: Record<string, string>; modified: Date }>([['moved', { attrs: {}, modified: new Date(0) }]]);
      const groupMembers = new Set<string>();
      let groupExists = false;
      const sharedEnabled = new Map([['moved', true], ['never', true]]);
      const sent: string[] = [];
      const cognito = {
        send: jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
          const n = cmd.constructor.name;
          const i = cmd.input;
          sent.push(n);
          if (n === 'ListUsersInGroupCommand' && i.UserPoolId === 'shared') {
            return { Users: [...sharedEnabled].map(([u, e]) => ({ Username: u, Enabled: e, Attributes: Object.entries(user()).map(([Name, Value]) => ({ Name, Value })) })) };
          }
          if (n === 'ListUsersInGroupCommand') return { Users: [...groupMembers].map((u) => ({ Username: u })) };
          if (n === 'ListUsersCommand') return { Users: [...tenantPool.keys()].map((u) => ({ Username: u })) };
          if (n === 'GetGroupCommand') {
            if (!groupExists) throw Object.assign(new Error('nf'), { name: 'ResourceNotFoundException' });
            return {};
          }
          if (n === 'CreateGroupCommand') groupExists = true;
          if (n === 'AdminCreateUserCommand') {
            expect(i.MessageAction).toBe('SUPPRESS');
            tenantPool.set(i.Username, { attrs: Object.fromEntries(i.UserAttributes.map((a: any) => [a.Name, a.Value])), modified: new Date() });
          }
          if (n === 'AdminSetUserPasswordCommand') expect(i.Permanent).toBe(true);
          if (n === 'AdminAddUserToGroupCommand') groupMembers.add(i.Username);
          if (n === 'AdminDisableUserCommand') sharedEnabled.set(i.Username, false);
          if (n === 'AdminEnableUserCommand') sharedEnabled.set(i.Username, true);
          if (n === 'AdminGetUserCommand') {
            const u = tenantPool.get(i.Username);
            if (!u) throw Object.assign(new Error('nf'), { name: 'UserNotFoundException' });
            return { Username: i.Username, UserLastModifiedDate: u.modified };
          }
          if (n === 'AdminDeleteUserCommand') tenantPool.delete(i.Username);
          return {};
        }),
      };
      const parameter = { value: JSON.stringify({ userPoolId: 'own', appClientId: 'c', tenantId: T, migrating: true }) };
      const ssm = {
        send: jest.fn(async (cmd: { constructor: { name: string }; input: { Value?: string } }) => {
          if (cmd.constructor.name === 'PutParameterCommand') parameter.value = cmd.input.Value!;
          return { Parameter: { Value: parameter.value } };
        }),
      };
      const cfn = { send: jest.fn(async () => ({ Stacks: [{ Outputs: [{ OutputKey: 'TenantUserpoolId', OutputValue: 'shared' }] }] })) };
      return { clients: { cognito, ssm, cfn }, tenantPool, groupMembers, sharedEnabled, sent, parameter };
    }

    function unpublish(w: ReturnType<typeof world>) {
      w.clients.ssm.send.mockImplementation(async () => {
        throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
      });
    }

    const args = (mode: 'dry-run' | 'apply' | 'retire-shared' | 'undo') => ({ tenantId: T, region: 'r', mode, tenantStack: 's', logDir: dir });

    it('dry run changes nothing; apply moves, groups and resumes; retire and undo reverse cleanly', async () => {
      const w = world();
      const out: string[] = [];
      expect(await run(args('dry-run'), w.clients, (l) => out.push(l))).toBe(2);
      expect(w.sent.filter((n) => /Create|Add|Disable|Set/.test(n))).toEqual([]);

      expect(await run(args('retire-shared'), w.clients, () => undefined)).toBe(3);

      expect(await run(args('apply'), w.clients, () => undefined)).toBe(0);
      expect(w.tenantPool.get('never')!.attrs['custom:edforgeUserId']).toBe('sid');
      expect([...w.groupMembers].sort()).toEqual(['moved', 'never']);
      const state = readState(statePath(dir, T), T);
      expect(state.created.map((c) => c.username)).toEqual(['never']);
      expect((fs.statSync(statePath(dir, T)).mode & 0o777).toString(8)).toBe('600');

      expect(await run(args('dry-run'), w.clients, () => undefined)).toBe(2);
      expect(JSON.parse(w.parameter.value).migrating).toBe(true);
      expect(await run(args('retire-shared'), w.clients, () => undefined)).toBe(0);
      expect([...w.sharedEnabled.values()]).toEqual([false, false]);
      expect(JSON.parse(w.parameter.value)).toEqual({ userPoolId: 'own', appClientId: 'c', tenantId: T });
      expect(await run(args('dry-run'), w.clients, () => undefined)).toBe(0);

      const undoOut: string[] = [];
      expect(await run(args('undo'), w.clients, (l) => undoOut.push(l))).toBe(0);
      expect([...w.sharedEnabled.values()]).toEqual([true, true]);
      expect(w.tenantPool.has('never')).toBe(true);
      expect(undoOut.join('\n')).toMatch(/still published/);
      expect(JSON.parse(w.parameter.value).migrating).toBe(true);

      unpublish(w);
      expect(await run(args('undo'), w.clients, () => undefined)).toBe(0);
      expect(w.tenantPool.has('never')).toBe(false);
      expect(w.tenantPool.has('moved')).toBe(true);
    });

    it('sets the password on resume for a user created before a failed password step', async () => {
      const w = world();
      const send = w.clients.cognito.send.getMockImplementation()!;
      let failOnce = true;
      w.clients.cognito.send.mockImplementation(async (cmd: any) => {
        if (cmd.constructor.name === 'AdminSetUserPasswordCommand' && failOnce) {
          failOnce = false;
          throw new Error('throttled');
        }
        return send(cmd);
      });
      await expect(run(args('apply'), w.clients, () => undefined)).rejects.toThrow('throttled');
      expect(readState(statePath(dir, T), T).created).toEqual([expect.objectContaining({ username: 'never', passwordSet: false })]);
      expect(await run(args('apply'), w.clients, () => undefined)).toBe(0);
      expect(readState(statePath(dir, T), T).created).toEqual([expect.objectContaining({ username: 'never', passwordSet: true })]);
    });

    it('undo keeps an account the user changed after it was created', async () => {
      const w = world();
      await run(args('apply'), w.clients, () => undefined);
      w.tenantPool.get('never')!.modified = new Date(Date.now() + 3_600_000);
      unpublish(w);
      const out: string[] = [];
      await run(args('undo'), w.clients, (l) => out.push(l));
      expect(w.tenantPool.has('never')).toBe(true);
      expect(out.join('\n')).toMatch(/kept: never/);
    });

    it('refuses everything but undo when the pool is not published', async () => {
      const w = world();
      w.clients.ssm.send.mockImplementation(async () => {
        throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
      });
      expect(await run(args('apply'), w.clients, () => undefined)).toBe(3);
    });
  });
});
