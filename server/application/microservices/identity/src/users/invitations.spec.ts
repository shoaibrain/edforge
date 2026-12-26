/**
 * CORE-8.B03 (LC-09) — one invitation row per invitation sent, under the
 * user, newest first in `GET /users/:id/invitations`; the USER row's
 * `lastInvitedAt` follows the latest. TenantAdmin only.
 */
import { NotFoundException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { InvitationHistory, invitationPrefix, invitationRow } from './invitations';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { LifecycleTable } from '../staff/staff-lifecycle-table.fixture';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

describe('invitation history (CORE-8.B03)', () => {
  it('a row carries who sent it, how, and when it lapses (7 days)', () => {
    const row = invitationRow(T, 'u1', 'created', 'admin-1', '2026-11-17T10:00:00.000Z');
    expect(row).toMatchObject({
      tenantId: T, entityType: 'USER_INVITATION', userId: 'u1', kind: 'created', sentBy: 'admin-1',
      sentAt: '2026-11-17T10:00:00.000Z', expiresAt: '2026-11-24T10:00:00.000Z',
    });
    expect(row.entityKey.startsWith(`${invitationPrefix('u1')}2026-11-17T10:00:00.000Z#`)).toBe(true);
  });

  it('record writes the row and the user\'s lastInvitedAt together; list returns newest first', async () => {
    const table = new LifecycleTable();
    table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', status: 'pending' });
    const history = new InvitationHistory(table as never);
    await history.record({} as never, ctx, 'u1', 'resent', '2026-11-10T00:00:00.000Z');
    const second = await history.record({} as never, ctx, 'u1', 'reissued', '2026-11-17T00:00:00.000Z');
    expect(table.rows.get(`${T}|USER#u1`)).toMatchObject({ lastInvitedAt: '2026-11-17T00:00:00.000Z' });
    const items = await history.list({} as never, T, 'u1');
    expect(items.map((i) => i.kind)).toEqual(['reissued', 'resent']);
    expect(items[0]).toEqual(second);
    expect(items[0]).not.toHaveProperty('entityKey');
  });

  it('createUser records the created invitation and sets lastInvitedAt on the new row', async () => {
    const puts: Array<Record<string, unknown>> = [];
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({ items: [] }),
      query: jest.fn().mockResolvedValue({ items: [] }),
      getItem: jest.fn().mockResolvedValue({ tier: 'basic' }),
      putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => { puts.push(item); }),
    };
    const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
    const svc = new UsersService(ddb as never, noop as never, noop as never, noop as never, noop as never, noop as never, noop as never);
    Object.assign(svc, { cognitoClient: { send: jest.fn().mockResolvedValue({ User: { Attributes: [{ Name: 'sub', Value: 'new-user' }] } }) }, peopleAudit: { record: jest.fn() } });
    await svc.createUser({ email: 'New@example.test', firstName: 'Ne', lastName: 'Wu' } as never, ctx);
    const user = puts.find((p) => p.entityType === 'USER');
    const invite = puts.find((p) => p.entityType === 'USER_INVITATION');
    expect(invite).toMatchObject({ userId: 'new-user', kind: 'created', sentBy: 'admin-1', sentAt: user?.lastInvitedAt });
  });

  it('listing an unknown user is 404', async () => {
    const svc = Object.create(UsersService.prototype) as UsersService;
    Object.assign(svc, { dynamoDBClient: { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(null) } });
    await expect(svc.listInvitations('nope', ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('role table: TenantAdmin only', async () => {
    const expected = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403]));
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    expect(await roleTable(h, { controller: UsersController, handler: UsersController.prototype.listInvitations, params: { id: 'u1' } }, async () => undefined)).toEqual(expected);
  });
});
