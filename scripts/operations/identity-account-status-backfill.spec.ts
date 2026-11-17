import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { activateCommand, applyPlan, assertTenant, BACKFILL_ACTOR, loadUsers, parseArgs, planBackfill, type UserRow } from './identity-account-status-backfill';

const T = 't-1';
const NOW = '2026-11-17T10:00:00.000Z';
const row = (id: string, over: Partial<UserRow> = {}): UserRow => ({ tenantId: T, entityKey: `USER#${id}`, status: 'pending', ...over });

describe('identity account status backfill (CORE-8.B02)', () => {
  it('plans only pending users who have signed in; invitations and other statuses stay', () => {
    const plan = planBackfill([
      row('a', { lastLoginAt: '2026-10-01T00:00:00.000Z' }),
      row('b'),
      row('c', { status: 'active', lastLoginAt: '2026-10-01T00:00:00.000Z' }),
      row('d', { status: 'inactive', lastLoginAt: '2026-10-01T00:00:00.000Z' }),
      row('e', { lastLoginAt: '2026-11-01T00:00:00.000Z' }),
    ]);
    expect(plan).toMatchObject({ users: 5, pending: 3 });
    expect(plan.toActivate.map((u) => u.entityKey)).toEqual(['USER#a', 'USER#e']);
  });

  it('the update activates only a row still pending with a sign-in, and dates it from the sign-in', () => {
    const cmd = activateCommand('edforge-identity-basic', row('a', { lastLoginAt: '2026-10-01T00:00:00.000Z' }), NOW);
    expect(cmd).toBeInstanceOf(UpdateCommand);
    const input = (cmd as unknown as { params?: Record<string, any>; input?: Record<string, any> });
    const p = input.params ?? input.input!;
    expect(p.Key).toEqual({ tenantId: T, entityKey: 'USER#a' });
    expect(p.ConditionExpression).toBe('#status = :pending AND attribute_exists(lastLoginAt)');
    expect(p.UpdateExpression).toContain('activatedAt = if_not_exists(activatedAt, :at)');
    expect(p.ExpressionAttributeValues).toMatchObject({ ':active': 'active', ':at': '2026-10-01T00:00:00.000Z', ':by': BACKFILL_ACTOR });
  });

  it('apply counts activations, and rows that changed meanwhile; anything else throws', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('cc'), { name: 'ConditionalCheckFailedException' }))
      .mockResolvedValueOnce({});
    await expect(applyPlan({ send } as never, 'tbl', [row('a'), row('b'), row('c')], NOW)).resolves.toEqual({ activated: 2, changedMeanwhile: 1 });
    send.mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
    await expect(applyPlan({ send } as never, 'tbl', [row('z')], NOW)).rejects.toThrow('throttled');
  });

  it('loads every page of USER rows for the tenant', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [row('a')], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [row('b')] });
    expect((await loadUsers({ send } as never, 'tbl', T)).map((u) => u.entityKey)).toEqual(['USER#a', 'USER#b']);
    const first = send.mock.calls[0][0];
    expect(first).toBeInstanceOf(QueryCommand);
    expect((first.params ?? first.input).ExpressionAttributeValues).toMatchObject({ ':tenant': T, ':p': 'USER#', ':t': 'USER' });
    expect((send.mock.calls[1][0].params ?? send.mock.calls[1][0].input).ExclusiveStartKey).toEqual({ k: 1 });
  });

  it('guards: METADATA with a tenantTag; --apply needs the exact name, and --production for production', () => {
    expect(() => parseArgs(['--region', 'r'])).toThrow('--tenant');
    expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply'])).toThrow('--confirm');
    expect(parseArgs(['--tenant', T, '--region', 'r'])).toMatchObject({ table: 'edforge-identity-basic', apply: false });
    expect(() => assertTenant(undefined, { apply: false, production: false })).toThrow('METADATA');
    expect(() => assertTenant({ name: 'Demo' }, { apply: false, production: false })).toThrow('tenantTag');
    expect(() => assertTenant({ name: 'Demo', tenantTag: 'pilot' }, { apply: true, confirm: 'demo', production: false })).toThrow('--confirm');
    expect(() => assertTenant({ name: 'Demo', tenantTag: 'production' }, { apply: true, confirm: 'Demo', production: false })).toThrow('--production');
    expect(() => assertTenant({ name: 'Demo', tenantTag: 'production' }, { apply: true, confirm: 'Demo', production: true })).not.toThrow();
  });
});
