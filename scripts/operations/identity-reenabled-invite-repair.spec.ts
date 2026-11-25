import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  applyPlan, assertTenant, candidates, cognitoReader, parseArgs, planRepair, REPAIR_ACTOR, restoreCommand, type UserRow,
} from './identity-reenabled-invite-repair';

const T = 't-1';
const NOW = '2026-11-25T10:00:00.000Z';
const row = (id: string, over: Partial<UserRow> = {}): UserRow => ({ tenantId: T, entityKey: `USER#${id}`, status: 'active', cognitoUsername: id, ...over });
const params = (cmd: unknown) => { const c = cmd as { input?: Record<string, any>; params?: Record<string, any> }; return c.input ?? c.params!; };

describe('identity re-enabled invitation repair (#1544)', () => {
  it('candidates are active rows with no sign-in', () => {
    const users = [
      row('a'),
      row('b', { lastLoginAt: '2026-10-01T00:00:00.000Z' }),
      row('c', { status: 'pending' }),
      row('d', { status: 'inactive' }),
      row('e', { cognitoUsername: undefined }),
    ];
    expect(candidates(users).map((u) => u.entityKey)).toEqual(['USER#a']);
  });

  it('restores only users Cognito still holds enabled in FORCE_CHANGE_PASSWORD', async () => {
    const cognito: Record<string, object> = {
      a: { enabled: true, userStatus: 'FORCE_CHANGE_PASSWORD' },
      b: { enabled: true, userStatus: 'CONFIRMED' },
      c: { enabled: false, userStatus: 'FORCE_CHANGE_PASSWORD' },
      d: { missing: true },
    };
    const plan = await planRepair(['a', 'b', 'c', 'd'].map((id) => row(id)), async (u) => cognito[u]);
    expect(plan).toMatchObject({ users: 4, activeWithoutSignIn: 4 });
    expect(plan.toRestore.map((u) => u.entityKey)).toEqual(['USER#a']);
  });

  it('the update sets pending only while the row is still active with no sign-in', () => {
    const cmd = restoreCommand('edforge-identity-basic', row('a'), NOW);
    expect(cmd).toBeInstanceOf(UpdateCommand);
    const p = params(cmd);
    expect(p.Key).toEqual({ tenantId: T, entityKey: 'USER#a' });
    expect(p.ConditionExpression).toBe('#status = :active AND attribute_not_exists(lastLoginAt)');
    expect(p.ExpressionAttributeValues).toMatchObject({ ':pending': 'pending', ':active': 'active', ':by': REPAIR_ACTOR });
  });

  it('apply counts rows that changed meanwhile and rethrows anything else', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' }));
    expect(await applyPlan({ send } as never, 'tbl', [row('a'), row('b')], NOW)).toEqual({ restored: 1, changedMeanwhile: 1 });
    const boom = jest.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'AccessDeniedException' }));
    await expect(applyPlan({ send: boom } as never, 'tbl', [row('a')], NOW)).rejects.toThrow('x');
  });

  it('reads Cognito only, and a user the pool lacks reads as missing', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Enabled: true, UserStatus: 'FORCE_CHANGE_PASSWORD' })
      .mockRejectedValueOnce(Object.assign(new Error('nf'), { name: 'UserNotFoundException' }));
    const read = cognitoReader({ send } as never, 'pool');
    expect(await read('a')).toEqual({ enabled: true, userStatus: 'FORCE_CHANGE_PASSWORD' });
    expect(await read('b')).toEqual({ missing: true });
    expect(send.mock.calls.map(([c]) => c.constructor.name)).toEqual(['AdminGetUserCommand', 'AdminGetUserCommand']);
  });

  it('dry run by default; apply needs the tenant name, and production needs --production', () => {
    expect(parseArgs(['--tenant', T, '--region', 'r'])).toMatchObject({ apply: false, table: 'edforge-identity-basic' });
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply'])).toThrow('--confirm');
    const meta = { name: 'School', tenantTag: 'production', cognitoUserPoolId: 'pool' };
    expect(assertTenant(meta, { apply: false, production: false })).toBe('pool');
    expect(() => assertTenant(meta, { apply: true, confirm: 'Other', production: true })).toThrow('tenant name');
    expect(() => assertTenant(meta, { apply: true, confirm: 'School', production: false })).toThrow('--production');
    expect(assertTenant(meta, { apply: true, confirm: 'School', production: true, userPool: 'override' })).toBe('override');
    expect(() => assertTenant({ name: 'School' }, { apply: false, production: false })).toThrow('tenantTag');
    expect(() => assertTenant({ name: 'School', tenantTag: 'pilot' }, { apply: false, production: false })).toThrow('user pool');
  });
});
