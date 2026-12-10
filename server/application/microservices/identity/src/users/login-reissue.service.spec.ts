/**
 * `PATCH /staff/:staffId/account` — a login nobody has signed in with moves to
 * a new sign-in email: a new Cognito user (the username is the email and
 * cannot change), every row under `USER#{old}` moved to `USER#{new}` with the
 * STAFF link in one transaction, the old Cognito user disabled first and
 * deleted after, the invitation sent to the new address. Refused for the
 * caller's own login, TenantAdmins, used or disabled logins, portal logins
 * and logins with rows it cannot move.
 */
import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { StaffController } from '../staff/staff.controller';
import { LOGIN_REISSUE_FOLLOW_UP, LoginReissueService, moveRow } from './login-reissue.service';

const T = 'tenant-1';
const PLACEHOLDER = 'tch004.binod.sah@pending.edforge.invalid';
const REAL = 'binod.sah@school.edu.np';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

type Row = Record<string, any>;

/** An in-memory identity table: base reads, GSI1/GSI2 lookups, and transactions with the condition forms the service writes. */
class Table {
  rows = new Map<string, Row>();
  /** Fails the next multi-item transaction (the reissue itself, not the lock write). */
  failNextReissue?: Error;
  getTableName() { return 'edforge-identity-basic'; }
  getSystemClient() { return {}; }
  async getClient() { return {}; }
  async getItem(_c: unknown, tenantId: string, key: string) {
    const r = this.rows.get(`${tenantId}|${key}`);
    return r ? structuredClone(r) : null;
  }
  async putItem(_c: unknown, item: Row) { this.rows.set(`${item.tenantId}|${item.entityKey}`, structuredClone(item)); }
  async deleteItem(_c: unknown, tenantId: string, key: string) { this.rows.delete(`${tenantId}|${key}`); }
  async updateItem(_c: unknown, tenantId: string, key: string, expr: string, values: Row, cond?: string, names: Record<string, string> = {}) {
    const current = this.rows.get(`${tenantId}|${key}`);
    if (cond && !evalCond(cond, current, values, names)) throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
    const row = applyUpdate({ ...(current ?? { tenantId, entityKey: key }) }, expr, values, names);
    this.rows.set(`${tenantId}|${key}`, row);
    return row;
  }
  async query(_c: unknown, tenantId: string, prefix: string) {
    return { items: [...this.rows.values()].filter((r) => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix)).map((r) => structuredClone(r)) };
  }
  async queryGSI(_c: unknown, index: string, pk: string, sk?: string, _op?: string, filter?: string, values: Row = {}) {
    const i = index.toLowerCase();
    return {
      items: [...this.rows.values()].filter((r) => r[`${i}pk`] === pk && (sk === undefined || r[`${i}sk`] === sk) && (!filter || r.tenantId === values[':tenantId'])),
    };
  }
  async transactWrite(_c: unknown, items: Row[]) {
    if (this.failNextReissue && items.length > 1) {
      const err = this.failNextReissue;
      this.failNextReissue = undefined;
      throw err;
    }
    const snapshot = new Map(this.rows);
    try {
      for (const item of items) {
        if (item.Put) {
          const { Item, ConditionExpression, ExpressionAttributeValues } = item.Put;
          const current = this.rows.get(`${Item.tenantId}|${Item.entityKey}`);
          if (ConditionExpression && !evalCond(ConditionExpression, current, ExpressionAttributeValues ?? {}, {})) throw new Error(`put ${Item.entityKey}`);
          this.rows.set(`${Item.tenantId}|${Item.entityKey}`, structuredClone(Item));
        } else if (item.Delete) {
          const { Key, ConditionExpression, ExpressionAttributeValues, ExpressionAttributeNames } = item.Delete;
          const current = this.rows.get(`${Key.tenantId}|${Key.entityKey}`);
          if (ConditionExpression && !evalCond(ConditionExpression, current, ExpressionAttributeValues ?? {}, ExpressionAttributeNames ?? {})) throw new Error(`delete ${Key.entityKey}`);
          this.rows.delete(`${Key.tenantId}|${Key.entityKey}`);
        } else if (item.Update) {
          const u = item.Update;
          const current = this.rows.get(`${u.Key.tenantId}|${u.Key.entityKey}`);
          if (u.ConditionExpression && !evalCond(u.ConditionExpression, current, u.ExpressionAttributeValues, u.ExpressionAttributeNames ?? {})) throw new Error(`update ${u.Key.entityKey}`);
          this.rows.set(`${u.Key.tenantId}|${u.Key.entityKey}`, applyUpdate({ ...(current ?? u.Key) }, u.UpdateExpression, u.ExpressionAttributeValues, u.ExpressionAttributeNames ?? {}));
        }
      }
    } catch (cause) {
      this.rows = snapshot;
      throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', cause });
    }
  }
}

function evalCond(cond: string, row: Row | undefined, values: Row, names: Record<string, string>): boolean {
  return cond.split(' AND ').every((part) => {
    const p = part.trim();
    const notExists = /^attribute_not_exists\((\w+)\)$/.exec(p);
    if (notExists) return row?.[notExists[1]] === undefined;
    const exists = /^attribute_exists\((\w+)\)$/.exec(p);
    if (exists) return row?.[exists[1]] !== undefined;
    const eq = /^(#?\w+) = (:\w+)$/.exec(p);
    if (eq) return row !== undefined && row[names[eq[1]] ?? eq[1]] === values[eq[2]];
    throw new Error(`unsupported condition: ${p}`);
  });
}

function applyUpdate(row: Row, expr: string, values: Row, names: Record<string, string>): Row {
  const [setPart, removePart] = expr.split(/\sREMOVE\s/);
  for (const assign of setPart.replace(/^SET\s+/, '').split(',')) {
    const [field, value] = assign.split('=').map((x) => x.trim());
    row[names[field] ?? field] = values[value];
  }
  for (const field of (removePart ?? '').split(',').map((x) => x.trim()).filter(Boolean)) delete row[field];
  return row;
}

interface CognitoUser { sub: string; status: string; enabled: boolean; attrs: Record<string, string>; groups: string[] }

/** The Cognito user pool: usernames are unique across tenants; `failOnce` makes one command type throw once. */
function cognitoPool() {
  const users = new Map<string, CognitoUser>();
  const invites: string[] = [];
  const failOnce = new Map<string, Error>();
  const notFound = () => Object.assign(new Error('User does not exist.'), { name: 'UserNotFoundException' });
  const send = jest.fn(async (cmd: { type: string; params: Row }) => {
    const p = cmd.params;
    const fail = failOnce.get(cmd.type);
    if (fail) {
      failOnce.delete(cmd.type);
      throw fail;
    }
    const user = users.get(p.Username);
    switch (cmd.type) {
      case 'AdminGetUserCommand':
        if (!user) throw notFound();
        return { Username: p.Username, UserStatus: user.status, Enabled: user.enabled, UserAttributes: Object.entries({ sub: user.sub, ...user.attrs }).map(([Name, Value]) => ({ Name, Value })) };
      case 'AdminCreateUserCommand': {
        if (p.MessageAction === 'RESEND') {
          if (!user) throw notFound();
          invites.push(p.Username);
          return {};
        }
        if (user) throw Object.assign(new Error('exists'), { name: 'UsernameExistsException' });
        const attrs = Object.fromEntries((p.UserAttributes as Array<{ Name: string; Value: string }>).map((a) => [a.Name, a.Value]));
        const created = { sub: `sub-${p.Username}`, status: 'FORCE_CHANGE_PASSWORD', enabled: true, attrs, groups: [] };
        users.set(p.Username, created);
        return { User: { Attributes: [{ Name: 'sub', Value: created.sub }] } };
      }
      case 'AdminDisableUserCommand':
      case 'AdminEnableUserCommand':
        if (!user) throw notFound();
        user.enabled = cmd.type === 'AdminEnableUserCommand';
        return {};
      case 'AdminDeleteUserCommand':
        if (!user) throw notFound();
        users.delete(p.Username);
        return {};
      case 'AdminAddUserToGroupCommand':
        user?.groups.push(p.GroupName);
        return {};
      case 'ListUsersCommand': {
        const email = /email = "(.*)"/.exec(p.Filter)?.[1];
        return { Users: [...users.entries()].filter(([, u]) => u.attrs.email === email).map(([Username]) => ({ Username })) };
      }
      default:
        throw new Error(`unexpected ${cmd.type}`);
    }
  });
  return { users, invites, failOnce, send };
}

function setup(over: { user?: Row; cognitoStatus?: string; extraRows?: Row[] } = {}) {
  const table = new Table();
  const pool = cognitoPool();
  const put = (row: Row) => table.rows.set(`${row.tenantId ?? T}|${row.entityKey}`, { tenantId: T, ...row });
  put({
    entityKey: 'USER#u-1', entityType: 'USER', userId: 'u-1', email: PLACEHOLDER, cognitoUsername: PLACEHOLDER, cognitoSub: 'u-1',
    firstName: 'Binod', lastName: 'Sah', globalRole: 'TenantUser', status: 'pending', staffId: 'st-1',
    gsi1pk: `EMAIL#${PLACEHOLDER}`, gsi1sk: `TENANT#${T}`, createdAt: '2026-12-09T07:06:00.000Z', createdBy: 'import', version: 3,
    ...over.user,
  });
  put({ entityKey: 'USER#u-1#PREFS', entityType: 'USER_PREFERENCES', userId: 'u-1', theme: 'system' });
  put({
    entityKey: 'USER#u-1#ROLE#sch-1', entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', schoolId: 'sch-1', role: 'Teacher', roles: ['Teacher'],
    gsi3pk: `TENANT#${T}#SCHOOL#sch-1`, gsi3sk: 'ROLE#Teacher#USER#u-1', isActive: true,
  });
  put({ entityKey: 'USER#u-1#INVITE#2026-12-10T02:34:00.000Z#i-1', entityType: 'USER_INVITATION', userId: 'u-1', kind: 'created' });
  // Another user whose id starts with `u-1`: never moved.
  put({ entityKey: 'USER#u-10', entityType: 'USER', userId: 'u-10', email: 'other@school.edu.np', cognitoUsername: 'other@school.edu.np', globalRole: 'TenantUser', status: 'active' });
  put({ entityKey: 'STAFF#st-1', entityType: 'STAFF', staffId: 'st-1', userId: 'u-1', email: PLACEHOLDER, gsi2pk: `EMAIL#${PLACEHOLDER}` });
  for (const row of over.extraRows ?? []) put(row);
  pool.users.set(PLACEHOLDER, {
    sub: 'u-1', status: over.cognitoStatus ?? 'FORCE_CHANGE_PASSWORD', enabled: true, groups: [T],
    attrs: { email: PLACEHOLDER, given_name: 'Binod', family_name: 'Sah', 'custom:tenantId': T, 'custom:userRole': 'TenantUser', 'custom:tenantTier': 'BASIC' },
  });
  const svc = new LoginReissueService(table as never);
  Object.assign(svc, { cognito: { send: pool.send }, userPoolId: 'pool-1' });
  const change = (email = REAL, userId = 'u-1', context = ctx) => svc.changeLoginEmail(userId, { email, reason: 'placeholder from the import' }, context);
  const rowsOf = (type: string) => [...table.rows.values()].filter((r) => r.entityType === type);
  const calls = (type: string) => pool.send.mock.calls.map(([c]) => c).filter((c) => c.type === type);
  return { svc, table, pool, change, rowsOf, calls };
}

const NEW_SUB = `sub-${REAL}`;

describe('LoginReissueService.changeLoginEmail', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('moves an unused login to the new email: new Cognito user, rows re-keyed, staff relinked, old user deleted, invitation sent', async () => {
    const s = setup();
    const res = await s.change(` ${REAL.toUpperCase()} `);

    expect(res).toMatchObject({ userId: NEW_SUB, previousUserId: 'u-1', email: REAL, accountStatus: 'invited', invitation: { userId: NEW_SUB, kind: 'reissued', sentBy: 'admin-1' } });

    const keys = [...s.table.rows.keys()];
    expect(keys.filter((k) => k === `${T}|USER#u-1` || k.startsWith(`${T}|USER#u-1#`))).toEqual([]);
    expect(s.table.rows.get(`${T}|USER#u-10`)).toMatchObject({ userId: 'u-10' });

    expect(s.table.rows.get(`${T}|USER#${NEW_SUB}`)).toMatchObject({
      userId: NEW_SUB, email: REAL, cognitoUsername: REAL, cognitoSub: NEW_SUB, gsi1pk: `EMAIL#${REAL}`, gsi1sk: `TENANT#${T}`,
      firstName: 'Binod', lastName: 'Sah', globalRole: 'TenantUser', status: 'pending', staffId: 'st-1', previousUserIds: ['u-1'],
      createdBy: 'import', updatedBy: 'admin-1', version: 4,
    });
    expect(s.table.rows.get(`${T}|USER#${NEW_SUB}#PREFS`)).toMatchObject({ userId: NEW_SUB, theme: 'system' });
    expect(s.table.rows.get(`${T}|USER#${NEW_SUB}#ROLE#sch-1`)).toMatchObject({ userId: NEW_SUB, gsi3sk: `ROLE#Teacher#USER#${NEW_SUB}`, gsi3pk: `TENANT#${T}#SCHOOL#sch-1` });
    expect(s.rowsOf('USER_INVITATION').map((r) => [r.userId, r.kind])).toEqual(expect.arrayContaining([[NEW_SUB, 'created'], [NEW_SUB, 'reissued']]));
    expect(s.table.rows.get(`${T}|STAFF#st-1`)).toMatchObject({ userId: NEW_SUB, email: REAL, gsi2pk: `EMAIL#${REAL}` });

    expect(s.rowsOf('PEOPLE_AUDIT')).toEqual([expect.objectContaining({
      action: 'LOGIN_REISSUED', actor: { userId: 'admin-1', kind: 'user' }, target: { type: 'USER', id: NEW_SUB }, reason: 'placeholder from the import',
      before: expect.objectContaining({ email: PLACEHOLDER, userId: 'u-1' }), after: expect.objectContaining({ email: REAL, userId: NEW_SUB }),
    })]);
    expect(s.table.rows.get(`${T}|LOGIN_REISSUE#u-1`)).toMatchObject({ status: 'committed', newUserId: NEW_SUB, newEmail: REAL });
    expect(s.rowsOf('OUTBOX')).toEqual([expect.objectContaining({ kind: LOGIN_REISSUE_FOLLOW_UP, status: 'delivered' })]);

    expect(s.pool.users.has(PLACEHOLDER)).toBe(false);
    expect(s.pool.users.get(REAL)).toMatchObject({
      enabled: true, groups: [T],
      attrs: { email: REAL, email_verified: 'true', given_name: 'Binod', family_name: 'Sah', 'custom:tenantId': T, 'custom:userRole': 'TenantUser', 'custom:tenantTier': 'BASIC' },
    });
    expect(s.calls('AdminCreateUserCommand')[0].params).toMatchObject({ Username: REAL, MessageAction: 'SUPPRESS' });
    expect(s.calls('AdminCreateUserCommand')[0].params).not.toHaveProperty('TemporaryPassword');
    expect(s.pool.invites).toEqual([REAL]);
    // The old login is disabled before the new one exists.
    const order = s.pool.send.mock.calls.map(([c]) => c.type);
    expect(order.indexOf('AdminDisableUserCommand')).toBeLessThan(order.findIndex((t, i) => t === 'AdminCreateUserCommand' && s.pool.send.mock.calls[i][0].params.MessageAction === 'SUPPRESS'));
  });

  it.each([
    ['the caller\'s own login', {}, undefined, { ...(ctx as object), userId: 'u-1' }, 'self'],
    ['a TenantAdmin', { user: { globalRole: 'TenantAdmin' } }, undefined, ctx, 'admin_target'],
    ['a login that has signed in', { user: { lastLoginAt: '2026-12-09T08:00:00.000Z' } }, undefined, ctx, 'signed_in'],
    ['an active account', { user: { status: 'active' } }, undefined, ctx, 'signed_in'],
    ['a login whose password is set in Cognito', {}, 'CONFIRMED', ctx, 'signed_in'],
    ['a disabled account', { user: { status: 'inactive' } }, undefined, ctx, 'disabled'],
    ['a parent portal login', { extraRows: [{ entityKey: 'USER#u-1#ROLE#sch-2', entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', role: 'Parent', roles: ['Parent'] }] }, undefined, ctx, 'portal_link'],
    ['a login with a calendar feed', { extraRows: [{ entityKey: 'USER#u-1#CALFEED#f-1', entityType: 'CALENDAR_FEED', userId: 'u-1' }] }, undefined, ctx, 'other_records'],
  ])('%s is refused with 409 and nothing changes', async (_name, over, cognitoStatus, context, reason) => {
    const s = setup({ ...(over as object), cognitoStatus });
    const before = new Map(s.table.rows);
    const err = await s.change(REAL, 'u-1', context as never).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_NOT_AVAILABLE', reason });
    expect(s.table.rows).toEqual(before);
    expect(s.calls('AdminDisableUserCommand')).toEqual([]);
    expect(s.calls('AdminCreateUserCommand')).toEqual([]);
  });

  it('a placeholder new email is 400 EMAIL_NOT_DELIVERABLE', async () => {
    const s = setup();
    const err = await s.change('again@pending.edforge.invalid').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_NOT_DELIVERABLE' });
    expect(s.pool.send).not.toHaveBeenCalled();
  });

  it('the email the login already has is 400 EMAIL_UNCHANGED', async () => {
    const s = setup({ user: { email: REAL, cognitoUsername: REAL } });
    const err = await s.change(REAL).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_UNCHANGED' });
  });

  it('an unknown user is 404', async () => {
    await expect(setup().change(REAL, 'nobody')).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('an email in use is 409 EMAIL_IN_USE; the old login stays enabled and the lock is released', () => {
    it.each([
      ['by another user of the tenant', (s: ReturnType<typeof setup>) => s.table.rows.set(`${T}|USER#u-2`, { tenantId: T, entityKey: 'USER#u-2', entityType: 'USER', userId: 'u-2', gsi1pk: `EMAIL#${REAL}`, gsi1sk: `TENANT#${T}` })],
      ['by a staff record of the tenant', (s: ReturnType<typeof setup>) => s.table.rows.set(`${T}|STAFF#st-2`, { tenantId: T, entityKey: 'STAFF#st-2', entityType: 'STAFF', staffId: 'st-2', gsi2pk: `EMAIL#${REAL}` })],
      ['as a Cognito username in another tenant', (s: ReturnType<typeof setup>) => s.pool.users.set(REAL, { sub: 'x', status: 'CONFIRMED', enabled: true, groups: [], attrs: { 'custom:tenantId': 'tenant-2' } })],
      ['as another Cognito user\'s email', (s: ReturnType<typeof setup>) => s.pool.users.set('someone-else', { sub: 'y', status: 'CONFIRMED', enabled: true, groups: [], attrs: { email: REAL } })],
    ])('%s', async (_name, arrange) => {
      const s = setup();
      arrange(s);
      const err = await s.change().catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IN_USE' });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
      expect(s.calls('AdminDisableUserCommand')).toEqual([]);
      expect(s.table.rows.has(`${T}|LOGIN_REISSUE#u-1`)).toBe(false);
      expect(s.table.rows.get(`${T}|USER#u-1`)).toMatchObject({ email: PLACEHOLDER });
    });
  });

  it('a transaction that fails is undone: the new Cognito user removed, the old one enabled, the lock released, no row changed', async () => {
    const s = setup();
    s.table.rows.get(`${T}|STAFF#st-1`)!.userId = 'someone-else';
    const before = new Map([...s.table.rows].map(([k, v]) => [k, structuredClone(v)]));
    const err = await s.change().catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_CONFLICT' });
    expect(s.pool.users.has(REAL)).toBe(false);
    expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
    expect(s.table.rows).toEqual(before);
    expect(s.pool.invites).toEqual([]);
  });

  it('a Cognito failure creating the new login is undone and rethrown', async () => {
    const s = setup();
    s.pool.failOnce.set('AdminCreateUserCommand', Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    await expect(s.change()).rejects.toMatchObject({ name: 'TooManyRequestsException' });
    expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
    expect(s.table.rows.has(`${T}|LOGIN_REISSUE#u-1`)).toBe(false);
  });

  it('when the new Cognito user cannot be removed, the lock keeps it, and a retry with the same email resumes with it', async () => {
    const s = setup();
    s.table.failNextReissue = Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException' });
    s.pool.failOnce.set('AdminDeleteUserCommand', new Error('network'));
    await expect(s.change()).rejects.toBeInstanceOf(ConflictException);
    expect(s.pool.users.has(REAL)).toBe(true);
    expect(s.table.rows.get(`${T}|LOGIN_REISSUE#u-1`)).toMatchObject({ status: 'started', newSub: NEW_SUB });

    await expect(s.change()).resolves.toMatchObject({ userId: NEW_SUB });
    expect(s.pool.users.has(PLACEHOLDER)).toBe(false);
    expect(s.pool.invites).toEqual([REAL]);
  });

  it('a change already in progress to another email is 409 LOGIN_EMAIL_CHANGE_IN_PROGRESS; a stale one is taken over', async () => {
    const s = setup();
    const lock = { tenantId: T, entityKey: 'LOGIN_REISSUE#u-1', entityType: 'LOGIN_REISSUE', userId: 'u-1', newEmail: 'other@school.edu.np', oldUsername: PLACEHOLDER, status: 'started', startedBy: 'admin-2' };
    s.table.rows.set(`${T}|LOGIN_REISSUE#u-1`, { ...lock, startedAt: new Date().toISOString() });
    const err = await s.change().catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_IN_PROGRESS' });
    expect(s.calls('AdminDisableUserCommand')).toEqual([]);

    s.table.rows.set(`${T}|LOGIN_REISSUE#u-1`, { ...lock, startedAt: new Date(Date.now() - 20 * 60_000).toISOString() });
    await expect(s.change()).resolves.toMatchObject({ userId: NEW_SUB });
  });

  it('when the invitation cannot be sent yet, the change stands and the outbox item retries it', async () => {
    const s = setup();
    const send = s.pool.send.getMockImplementation()!;
    let resends = 0;
    s.pool.send.mockImplementation(async (cmd) => {
      if (cmd.type === 'AdminCreateUserCommand' && cmd.params.MessageAction === 'RESEND' && resends++ === 0) throw new Error('ses down');
      return send(cmd);
    });

    await expect(s.change()).resolves.toMatchObject({ userId: NEW_SUB });
    const [item] = s.rowsOf('OUTBOX');
    expect(item).toMatchObject({ status: 'pending', attempts: 1 });
    expect(s.pool.users.has(PLACEHOLDER)).toBe(false);

    await s.svc.followUp(item as never);
    expect(s.pool.invites).toEqual([REAL]);
  });
});

describe('PATCH /staff/:staffId/account', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('changes the login of the staff member', async () => {
    const s = setup();
    await expect(s.svc.changeStaffLoginEmail('st-1', { email: REAL, reason: 'typo' }, ctx)).resolves.toMatchObject({ userId: NEW_SUB, previousUserId: 'u-1' });
    expect(s.table.rows.get(`${T}|STAFF#st-1`)).toMatchObject({ userId: NEW_SUB, email: REAL });
  });

  it('a staff member without a login is 409 STAFF_HAS_NO_LOGIN; an unknown one is 404', async () => {
    const s = setup();
    s.table.rows.set(`${T}|STAFF#st-2`, { tenantId: T, entityKey: 'STAFF#st-2', entityType: 'STAFF', staffId: 'st-2', email: PLACEHOLDER });
    const err = await s.svc.changeStaffLoginEmail('st-2', { email: REAL, reason: 'typo' }, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_HAS_NO_LOGIN' });
    await expect(s.svc.changeStaffLoginEmail('nope', { email: REAL, reason: 'typo' }, ctx)).rejects.toBeInstanceOf(NotFoundException);
    expect(s.pool.send).not.toHaveBeenCalled();
  });

  it('an Idempotency-Key is required', async () => {
    const controller = new StaffController({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const err = await controller.changeStaffLoginEmail('st-1', { email: REAL, reason: 'typo' } as never, { tenantId: T, userId: 'admin-1' } as never, { headers: {} } as never).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
  });

  it('role table: TenantAdmin only', async () => {
    const expected = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403]));
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    expect(await roleTable(h, { controller: StaffController, handler: StaffController.prototype.changeStaffLoginEmail, params: { staffId: 'st-1' } }, async () => undefined)).toEqual(expected);
  });
});

describe('moveRow', () => {
  it('rewrites the key, userId and GSI keys naming the old id, and nothing else', () => {
    expect(moveRow(
      { tenantId: T, entityKey: 'USER#u-1#ROLE#s', entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', gsi3sk: 'ROLE#Teacher#USER#u-1', assignedBy: 'u-1', schoolId: 's' },
      'u-1', 'n-9',
    )).toEqual({ tenantId: T, entityKey: 'USER#n-9#ROLE#s', entityType: 'ROLE_ASSIGNMENT', userId: 'n-9', gsi3sk: 'ROLE#Teacher#USER#n-9', assignedBy: 'u-1', schoolId: 's' });
  });
});
