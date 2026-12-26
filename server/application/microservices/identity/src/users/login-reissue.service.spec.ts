/**
 * `PATCH /staff/:staffId/account` (`action: 'change_email'`) — a staff login
 * nobody has signed in with moves to a new sign-in email: a new Cognito user
 * (the username is the email and cannot change), every row under `USER#{old}`
 * moved to `USER#{new}` with the STAFF link and an alias in one transaction,
 * the old Cognito user disabled first and deleted after, the invitation sent
 * to the new address. One change per login at a time; a failure is undone or
 * left on the lock for the next attempt to clean up.
 *
 * The fakes refuse what DynamoDB and Cognito refuse: conditions, transactions
 * over 100 items or naming a key twice, group adds and RESEND for users that
 * do not exist or have signed in, and every new Cognito user gets a new sub.
 */
import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { StaffController } from '../staff/staff.controller';
import { IdempotencyService } from '../common/services/idempotency.service';
import { LOGIN_REISSUE_FOLLOW_UP, LOGIN_REISSUE_STRAGGLERS, LoginReissueService, moveRow } from './login-reissue.service';

const T = 'tenant-1';
const PLACEHOLDER = 'tch004.binod.sah@pending.edforge.invalid';
const REAL = 'binod.sah@school.edu.np';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

type Row = Record<string, any>;

const cancelled = (cause: unknown) => Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', cause });

/** An in-memory identity table: base reads, GSI1/GSI2 lookups, conditional writes and transactions as DynamoDB evaluates them. */
class Table {
  rows = new Map<string, Row>();
  /** Fails the next multi-item transaction (the change itself, not a lock write). */
  failNextReissue?: Error;
  getTableName() { return 'edforge-identity-basic'; }
  getSystemClient() { return {}; }
  async getClient() { return {}; }
  async getItem(_c: unknown, tenantId: string, key: string) {
    const r = this.rows.get(`${tenantId}|${key}`);
    return r ? structuredClone(r) : null;
  }
  async putItem(_c: unknown, item: Row, cond?: string) {
    if (cond && !evalCond(cond, this.rows.get(`${item.tenantId}|${item.entityKey}`), {}, {})) throw conditional();
    this.rows.set(`${item.tenantId}|${item.entityKey}`, structuredClone(item));
  }
  async deleteItem(_c: unknown, tenantId: string, key: string) { this.rows.delete(`${tenantId}|${key}`); }
  async updateItem(_c: unknown, tenantId: string, key: string, expr: string, values: Row, cond?: string, names: Record<string, string> = {}) {
    const current = this.rows.get(`${tenantId}|${key}`);
    if (cond && !evalCond(cond, current, values, names)) throw conditional();
    const row = applyUpdate(structuredClone(current ?? { tenantId, entityKey: key }), expr, values, names);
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
    if (items.length > 100) throw Object.assign(new Error('Member must have length less than or equal to 100'), { name: 'ValidationException' });
    const keys = items.map((item) => {
      const op = item.Put ?? item.Delete ?? item.Update;
      const key = item.Put ? op.Item : op.Key;
      return `${key.tenantId}|${key.entityKey}`;
    });
    if (new Set(keys).size !== keys.length) throw Object.assign(new Error('Transaction request cannot include multiple operations on one item'), { name: 'ValidationException' });
    if (this.failNextReissue && items.length > 1) {
      const err = this.failNextReissue;
      this.failNextReissue = undefined;
      throw err;
    }
    const snapshot = new Map(this.rows);
    try {
      for (const item of items) {
        const op = item.Put ?? item.Delete ?? item.Update;
        const key = item.Put ? `${op.Item.tenantId}|${op.Item.entityKey}` : `${op.Key.tenantId}|${op.Key.entityKey}`;
        const current = this.rows.get(key);
        if (op.ConditionExpression && !evalCond(op.ConditionExpression, current, op.ExpressionAttributeValues ?? {}, op.ExpressionAttributeNames ?? {})) {
          throw new Error(`condition on ${key}`);
        }
        if (item.Put) this.rows.set(key, structuredClone(op.Item));
        else if (item.Delete) this.rows.delete(key);
        else this.rows.set(key, applyUpdate(structuredClone(current ?? op.Key), op.UpdateExpression, op.ExpressionAttributeValues, op.ExpressionAttributeNames ?? {}));
      }
    } catch (cause) {
      this.rows = snapshot;
      throw cancelled(cause);
    }
  }
}

const conditional = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

function evalCond(cond: string, row: Row | undefined, values: Row, names: Record<string, string>): boolean {
  const n = (f: string) => names[f] ?? f;
  return cond.split(' AND ').every((part) => {
    const p = part.trim();
    const notExists = /^attribute_not_exists\((#?\w+)\)$/.exec(p);
    if (notExists) return row?.[n(notExists[1])] === undefined;
    const exists = /^attribute_exists\((#?\w+)\)$/.exec(p);
    if (exists) return row?.[n(exists[1])] !== undefined;
    const eq = /^(#?\w+) = (:\w+)$/.exec(p);
    if (eq) {
      if (!(eq[2] in values)) throw new Error(`unknown value ${eq[2]}`);
      return row !== undefined && row[n(eq[1])] === values[eq[2]];
    }
    throw new Error(`unsupported condition: ${p}`);
  });
}

/** Splits on commas outside parentheses. */
function splitTop(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function applyUpdate(row: Row, expr: string, values: Row, names: Record<string, string>): Row {
  const n = (f: string) => names[f] ?? f;
  const set = /SET\s+(.*?)(?=\s+REMOVE\s|$)/.exec(expr)?.[1];
  const remove = /REMOVE\s+(.*?)(?=\s+SET\s|$)/.exec(expr)?.[1];
  for (const assign of set ? splitTop(set) : []) {
    const [field, value] = assign.split(/\s*=\s*([\s\S]*)/);
    const add = /^if_not_exists\((#?\w+),\s*(:\w+)\)\s*\+\s*(:\w+)$/.exec(value);
    if (add) row[n(field)] = (row[n(add[1])] ?? values[add[2]]) + values[add[3]];
    else {
      if (!(value in values)) throw new Error(`unknown value ${value}`);
      row[n(field)] = values[value];
    }
  }
  for (const field of remove ? splitTop(remove) : []) delete row[n(field)];
  return row;
}

interface CognitoUser { sub: string; status: string; enabled: boolean; attrs: Record<string, string>; groups: string[]; createdAt: Date }

/** The shared Cognito user pool: usernames unique across tenants, a new sub for every new user; `before` runs once ahead of a command. */
function cognitoPool() {
  const users = new Map<string, CognitoUser>();
  const invites: string[] = [];
  const failOnce = new Map<string, Error>();
  const before = new Map<string, (params: Row) => unknown>();
  const notFound = () => Object.assign(new Error('User does not exist.'), { name: 'UserNotFoundException' });
  const send = jest.fn(async (cmd: { type: string; params: Row }) => {
    const p = cmd.params;
    const hook = before.get(cmd.type);
    if (hook) {
      before.delete(cmd.type);
      await hook(p);
    }
    const fail = failOnce.get(cmd.type);
    if (fail) {
      failOnce.delete(cmd.type);
      throw fail;
    }
    const user = users.get(p.Username);
    switch (cmd.type) {
      case 'AdminGetUserCommand':
        if (!user) throw notFound();
        return {
          Username: p.Username, UserStatus: user.status, Enabled: user.enabled, UserCreateDate: user.createdAt,
          UserAttributes: Object.entries({ sub: user.sub, ...user.attrs }).map(([Name, Value]) => ({ Name, Value })),
        };
      case 'AdminCreateUserCommand': {
        if (p.MessageAction === 'RESEND') {
          if (!user) throw notFound();
          if (user.status !== 'FORCE_CHANGE_PASSWORD') throw Object.assign(new Error('User is not in FORCE_CHANGE_PASSWORD'), { name: 'UnsupportedUserStateException' });
          invites.push(p.Username);
          return {};
        }
        if (user) throw Object.assign(new Error('exists'), { name: 'UsernameExistsException' });
        const attrs = Object.fromEntries((p.UserAttributes as Array<{ Name: string; Value: string }>).map((a) => [a.Name, a.Value]));
        const created: CognitoUser = { sub: randomUUID(), status: 'FORCE_CHANGE_PASSWORD', enabled: true, attrs, groups: [], createdAt: new Date() };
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
        if (!user) throw notFound();
        user.groups.push(p.GroupName);
        return {};
      case 'ListUsersCommand': {
        const email = /email = "(.*)"/.exec(p.Filter)?.[1];
        return { Users: [...users.entries()].filter(([, u]) => u.attrs.email === email).slice(0, p.Limit ?? 60).map(([Username]) => ({ Username })) };
      }
      default:
        throw new Error(`unexpected ${cmd.type}`);
    }
  });
  return { users, invites, failOnce, before, send };
}

function setup(over: { user?: Row; staff?: Row; cognito?: Partial<CognitoUser>; extraRows?: Row[] } = {}) {
  const table = new Table();
  const pool = cognitoPool();
  const put = (row: Row) => table.rows.set(`${row.tenantId ?? T}|${row.entityKey}`, { tenantId: T, ...row });
  put({
    entityKey: 'USER#u-1', entityType: 'USER', userId: 'u-1', email: PLACEHOLDER, cognitoUsername: PLACEHOLDER, cognitoSub: 'u-1',
    firstName: 'Binod', lastName: 'Sah', globalRole: 'TenantUser', status: 'pending', staffId: 'st-1',
    gsi1pk: `EMAIL#${PLACEHOLDER}`, gsi1sk: `TENANT#${T}`, createdAt: '2026-12-09T07:06:00.000Z', createdBy: 'import', version: 3,
    ...over.user,
  });
  put({ entityKey: 'USER#u-1#PREFS', entityType: 'USER_PREFERENCES', userId: 'u-1', theme: 'system', updatedAt: '2026-12-09T07:06:00.000Z' });
  put({
    entityKey: 'USER#u-1#ROLE#sch-1', entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', schoolId: 'sch-1', role: 'Teacher', roles: ['Teacher'],
    gsi3pk: `TENANT#${T}#SCHOOL#sch-1`, gsi3sk: 'ROLE#Teacher#USER#u-1', isActive: true, version: 1,
  });
  put({ entityKey: 'USER#u-1#INVITE#2026-12-10T02:34:00.000Z#i-1', entityType: 'USER_INVITATION', userId: 'u-1', kind: 'created' });
  // Another user whose id starts with `u-1`: never moved.
  put({ entityKey: 'USER#u-10', entityType: 'USER', userId: 'u-10', email: 'other@school.edu.np', cognitoUsername: 'other@school.edu.np', globalRole: 'TenantUser', status: 'active' });
  put({ entityKey: 'STAFF#st-1', entityType: 'STAFF', staffId: 'st-1', userId: 'u-1', email: PLACEHOLDER, gsi2pk: `EMAIL#${PLACEHOLDER}`, employmentStatus: 'active', version: 5, ...over.staff });
  for (const row of over.extraRows ?? []) put(row);
  pool.users.set(PLACEHOLDER, {
    sub: 'u-1', status: 'FORCE_CHANGE_PASSWORD', enabled: true, groups: [T], createdAt: new Date('2026-12-09T07:06:00.000Z'),
    attrs: { email: PLACEHOLDER, given_name: 'Binod', family_name: 'Sah', 'custom:tenantId': T, 'custom:userRole': 'TenantUser', 'custom:tenantTier': 'BASIC' },
    ...over.cognito,
  });
  const svc = new LoginReissueService(table as never);
  Object.assign(svc, { cognito: { send: pool.send }, userPoolId: 'pool-1' });
  const change = (email = REAL, staffId = 'st-1', context = ctx) =>
    svc.changeStaffLoginEmail(staffId, { action: 'change_email', email, reason: 'placeholder from the import' }, context);
  const rowsOf = (type: string) => [...table.rows.values()].filter((r) => r.entityType === type);
  const calls = (type: string) => pool.send.mock.calls.map(([c]) => c).filter((c) => c.type === type);
  const newSub = () => pool.users.get(REAL)?.sub as string;
  const lock = () => table.rows.get(`${T}|LOGIN_REISSUE#u-1`);
  return { svc, table, pool, change, rowsOf, calls, newSub, lock };
}

const quiet = () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());
};

describe('LoginReissueService.changeStaffLoginEmail', () => {
  quiet();

  it('a person marked "no contact" is not moved to a new email and is sent nothing', async () => {
    const s = setup({ extraRows: [{ entityKey: 'SCHOOL#sch-1', entityType: 'SCHOOL', schoolId: 'sch-1' }] });
    Object.assign((s.svc as unknown as { contactMarks: object }).contactMarks, {
      ddb: { send: jest.fn().mockResolvedValue({ Items: [{ studentId: 'st1', guardians: [{ email: REAL, contactRestricted: true }] }] }) },
    });
    const err = await s.change().catch((e) => e);
    expect(err.getResponse?.()).toMatchObject({ code: 'CONTACT_RESTRICTED' });
    expect(s.pool.send).not.toHaveBeenCalled();
    expect(s.pool.invites).toEqual([]);
    expect(s.lock()).toBeUndefined();
  });

  it('moves an unused login to the new email: new Cognito user, rows re-keyed, staff relinked, alias recorded, old user deleted, invitation sent', async () => {
    const s = setup();
    const res = await s.change(` ${REAL.toUpperCase()} `);
    const sub = s.newSub();

    expect(res).toMatchObject({ userId: sub, previousUserId: 'u-1', email: REAL, accountStatus: 'invited', invitation: { userId: sub, kind: 'email_changed', sentBy: 'admin-1' } });

    const keys = [...s.table.rows.keys()];
    expect(keys.filter((k) => k === `${T}|USER#u-1` || k.startsWith(`${T}|USER#u-1#`))).toEqual([]);
    expect(s.table.rows.get(`${T}|USER#u-10`)).toMatchObject({ userId: 'u-10' });

    expect(s.table.rows.get(`${T}|USER#${sub}`)).toMatchObject({
      userId: sub, email: REAL, cognitoUsername: REAL, cognitoSub: sub, gsi1pk: `EMAIL#${REAL}`, gsi1sk: `TENANT#${T}`,
      firstName: 'Binod', lastName: 'Sah', globalRole: 'TenantUser', status: 'pending', staffId: 'st-1', previousUserIds: ['u-1'],
      createdBy: 'import', updatedBy: 'admin-1', version: 4,
    });
    expect(s.table.rows.get(`${T}|USER#${sub}#PREFS`)).toMatchObject({ userId: sub, theme: 'system' });
    expect(s.table.rows.get(`${T}|USER#${sub}#ROLE#sch-1`)).toMatchObject({ userId: sub, gsi3sk: `ROLE#Teacher#USER#${sub}`, gsi3pk: `TENANT#${T}#SCHOOL#sch-1` });
    expect(s.rowsOf('USER_INVITATION').map((r) => [r.userId, r.kind])).toEqual(expect.arrayContaining([[sub, 'created'], [sub, 'email_changed']]));
    expect(s.table.rows.get(`${T}|STAFF#st-1`)).toMatchObject({ userId: sub, email: REAL, gsi2pk: `EMAIL#${REAL}`, version: 6 });
    expect(s.table.rows.get(`${T}|USER_ALIAS#u-1`)).toMatchObject({ entityType: 'USER_ALIAS', aliasOf: 'u-1', userId: sub });

    expect(s.rowsOf('PEOPLE_AUDIT')).toEqual([expect.objectContaining({
      action: 'LOGIN_REISSUED', actor: { userId: 'admin-1', kind: 'user' }, target: { type: 'USER', id: sub }, reason: 'placeholder from the import',
      before: expect.objectContaining({ userId: 'u-1' }), after: expect.objectContaining({ emailChanged: true, userId: sub }),
    })]);
    expect(s.lock()).toMatchObject({ status: 'committed', newUserId: sub, newEmail: REAL, result: res, ttl: expect.any(Number) });
    const outbox = s.rowsOf('OUTBOX');
    expect(outbox.find((o) => o.kind === LOGIN_REISSUE_FOLLOW_UP)).toMatchObject({ status: 'delivered' });
    const stragglers = outbox.find((o) => o.kind === LOGIN_REISSUE_STRAGGLERS);
    expect(stragglers).toMatchObject({ status: 'pending', payload: { oldUserId: 'u-1', newUserId: sub } });
    expect(Date.parse(stragglers!.nextAttemptAt) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(stragglers!.gsi15sk).toBe(stragglers!.nextAttemptAt);

    expect(s.pool.users.has(PLACEHOLDER)).toBe(false);
    expect(s.pool.users.get(REAL)).toMatchObject({
      enabled: true, groups: [T],
      attrs: { email: REAL, email_verified: 'true', given_name: 'Binod', family_name: 'Sah', 'custom:tenantId': T, 'custom:userRole': 'TenantUser', 'custom:tenantTier': 'BASIC' },
    });
    expect(s.calls('AdminCreateUserCommand')[0].params).toMatchObject({ Username: REAL, MessageAction: 'SUPPRESS' });
    expect(s.calls('AdminCreateUserCommand')[0].params).not.toHaveProperty('TemporaryPassword');
    expect(s.pool.invites).toEqual([REAL]);
    const order = s.pool.send.mock.calls.map(([c]) => c.type);
    expect(order.indexOf('AdminDisableUserCommand')).toBeLessThan(order.findIndex((t, i) => t === 'AdminCreateUserCommand' && s.pool.send.mock.calls[i][0].params.MessageAction === 'SUPPRESS'));
  });

  it('a USER row without the staff back-link is relinked from the route\'s staff member', async () => {
    const s = setup({ user: { staffId: undefined } });
    await s.change();
    expect(s.table.rows.get(`${T}|STAFF#st-1`)).toMatchObject({ userId: s.newSub(), email: REAL });
    expect(s.table.rows.get(`${T}|USER#${s.newSub()}`)).toMatchObject({ staffId: 'st-1' });
  });

  it.each([
    ['the caller\'s own login', {}, { ...(ctx as object), userId: 'u-1' }, 'self'],
    ['a TenantAdmin', { user: { globalRole: 'TenantAdmin' } }, ctx, 'admin_target'],
    ['a login that has signed in', { user: { lastLoginAt: '2026-12-09T08:00:00.000Z' } }, ctx, 'signed_in'],
    ['an active account', { user: { status: 'active' } }, ctx, 'signed_in'],
    ['a login whose password is set in Cognito', { cognito: { status: 'CONFIRMED' } }, ctx, 'signed_in'],
    ['a disabled account', { user: { status: 'inactive' } }, ctx, 'disabled'],
    ['a pending account disabled in Cognito', { cognito: { enabled: false } }, ctx, 'disabled'],
    ['a parent portal login', { extraRows: [{ entityKey: 'USER#u-1#ROLE#sch-2', entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', role: 'Parent', roles: ['Parent'] }] }, ctx, 'portal_link'],
    ['a login with a calendar feed', { extraRows: [{ entityKey: 'USER#u-1#CALFEED#f-1', entityType: 'CALENDAR_FEED', userId: 'u-1' }] }, ctx, 'other_records'],
    ['a login with more rows than one transaction holds', {
      extraRows: Array.from({ length: 43 }, (_, i) => ({ entityKey: `USER#u-1#ROLE#x-${i}`, entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', role: 'Teacher' })),
    }, ctx, 'other_records'],
    ['a login linked to another staff member', { user: { staffId: 'st-9' } }, ctx, 'other_staff'],
  ])('%s is refused with 409 and nothing changes', async (_name, over, context, reason) => {
    const s = setup(over as never);
    const before = new Map([...s.table.rows].map(([k, v]) => [k, structuredClone(v)]));
    const err = await s.change(REAL, 'st-1', context as never).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_NOT_AVAILABLE', reason });
    expect(s.table.rows).toEqual(before);
    expect(s.calls('AdminDisableUserCommand')).toEqual([]);
    expect(s.calls('AdminCreateUserCommand')).toEqual([]);
  });

  it('the most rows one transaction holds still move (46 rows: 99 items)', async () => {
    const s = setup({ extraRows: Array.from({ length: 42 }, (_, i) => ({ entityKey: `USER#u-1#ROLE#x-${i}`, entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', role: 'Teacher' })) });
    await expect(s.change()).resolves.toMatchObject({ previousUserId: 'u-1' });
  });

  it('a login whose Cognito user is gone is 409 login_missing, not a 500', async () => {
    const s = setup();
    s.pool.users.delete(PLACEHOLDER);
    const err = await s.change().catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_NOT_AVAILABLE', reason: 'login_missing' });
    expect(s.lock()).toBeUndefined();
  });

  it.each(['terminated', 'resigned', 'suspended'])('a %s staff member gets no new login: 409 STAFF_NOT_ACTIVE', async (employmentStatus) => {
    const s = setup({ staff: { employmentStatus } });
    const err = await s.change().catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_NOT_ACTIVE' });
    expect(s.pool.send).not.toHaveBeenCalled();
  });

  it('a placeholder new email is 400 EMAIL_NOT_DELIVERABLE', async () => {
    const s = setup();
    const err = await s.change('again@pending.edforge.invalid').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_NOT_DELIVERABLE' });
    expect(s.pool.send).not.toHaveBeenCalled();
  });

  it('the email the login already has, with no change behind it, is 400 EMAIL_UNCHANGED', async () => {
    const s = setup({ user: { email: REAL, cognitoUsername: REAL } });
    const err = await s.change(REAL).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_UNCHANGED' });
  });

  it('a retry after the response was lost gets the same result, and nothing runs again', async () => {
    const s = setup();
    const first = await s.change();
    const sends = s.pool.send.mock.calls.length;
    await expect(s.change()).resolves.toEqual(first);
    expect(s.pool.send.mock.calls.length).toBe(sends);
  });

  it('an unknown staff member is 404; one without a login is 409 STAFF_HAS_NO_LOGIN', async () => {
    const s = setup();
    s.table.rows.set(`${T}|STAFF#st-2`, { tenantId: T, entityKey: 'STAFF#st-2', entityType: 'STAFF', staffId: 'st-2', email: PLACEHOLDER });
    await expect(s.change(REAL, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    const err = await s.change(REAL, 'st-2').catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_HAS_NO_LOGIN' });
    expect(s.pool.send).not.toHaveBeenCalled();
  });

  describe('an email in use is 409 EMAIL_IN_USE; the old login stays enabled and the lock is released', () => {
    it.each([
      ['by another user of the tenant', (s: ReturnType<typeof setup>) => s.table.rows.set(`${T}|USER#u-2`, { tenantId: T, entityKey: 'USER#u-2', entityType: 'USER', userId: 'u-2', gsi1pk: `EMAIL#${REAL}`, gsi1sk: `TENANT#${T}` })],
      ['by another staff record of the tenant', (s: ReturnType<typeof setup>) => s.table.rows.set(`${T}|STAFF#st-2`, { tenantId: T, entityKey: 'STAFF#st-2', entityType: 'STAFF', staffId: 'st-2', gsi2pk: `EMAIL#${REAL}` })],
      ['as a Cognito username in another tenant', (s: ReturnType<typeof setup>) => s.pool.users.set(REAL, { sub: 'x', status: 'CONFIRMED', enabled: true, groups: [], createdAt: new Date(), attrs: { 'custom:tenantId': 'tenant-2' } })],
      ['as another Cognito user\'s email', (s: ReturnType<typeof setup>) => s.pool.users.set('someone-else', { sub: 'y', status: 'CONFIRMED', enabled: true, groups: [], createdAt: new Date(), attrs: { email: REAL } })],
    ])('%s', async (_name, arrange) => {
      const s = setup();
      arrange(s);
      const err = await s.change().catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IN_USE' });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
      expect(s.calls('AdminDisableUserCommand')).toEqual([]);
      expect(s.lock()).toBeUndefined();
      expect(s.table.rows.get(`${T}|USER#u-1`)).toMatchObject({ email: PLACEHOLDER });
    });

    it('this person\'s own staff record already carrying the new email is not a conflict', async () => {
      const s = setup({ staff: { email: REAL, gsi2pk: `EMAIL#${REAL}` } });
      await expect(s.change()).resolves.toMatchObject({ email: REAL });
    });
  });

  describe('a failure before the commit', () => {
    it('a transaction that fails is undone: the new Cognito user removed, the old one enabled, the lock released, no row changed', async () => {
      const s = setup();
      s.pool.before.set('AdminAddUserToGroupCommand', () => { s.table.rows.get(`${T}|STAFF#st-1`)!.userId = 'someone-else'; });
      const before = new Map([...s.table.rows].map(([k, v]) => [k, structuredClone(v)]));
      before.get(`${T}|STAFF#st-1`)!.userId = 'someone-else';
      const err = await s.change().catch((e) => e);
      expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_CONFLICT' });
      expect(s.pool.users.has(REAL)).toBe(false);
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
      expect(s.table.rows).toEqual(before);
      expect(s.pool.invites).toEqual([]);
    });

    it('a row changed by someone else meanwhile cancels the change: 409 LOGIN_EMAIL_CHANGE_CONFLICT, nothing lost', async () => {
      const s = setup();
      s.pool.before.set('AdminAddUserToGroupCommand', () => {
        const role = s.table.rows.get(`${T}|USER#u-1#ROLE#sch-1`)!;
        Object.assign(role, { roles: ['Teacher', 'ClassTeacher'], version: 2 });
      });
      const err = await s.change().catch((e) => e);
      expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_CONFLICT' });
      expect(s.table.rows.get(`${T}|USER#u-1#ROLE#sch-1`)).toMatchObject({ roles: ['Teacher', 'ClassTeacher'], version: 2 });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
      expect(s.pool.users.has(REAL)).toBe(false);
    });

    it('employment ended meanwhile: the change is cancelled and the old login is NOT enabled again', async () => {
      const s = setup();
      s.pool.before.set('AdminAddUserToGroupCommand', () => {
        Object.assign(s.table.rows.get(`${T}|STAFF#st-1`)!, { employmentStatus: 'terminated', version: 6 });
      });
      const err = await s.change().catch((e) => e);
      expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_CONFLICT' });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: false });
      expect(s.pool.users.has(REAL)).toBe(false);
      expect(s.lock()).toBeUndefined();
      expect(s.table.rows.get(`${T}|USER#u-1`)).toMatchObject({ email: PLACEHOLDER });
    });

    it('the old login disabled by someone else before the change is never enabled by it', async () => {
      const s = setup({ cognito: { enabled: false } });
      await s.change().catch(() => undefined);
      expect(s.calls('AdminEnableUserCommand')).toEqual([]);
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: false });
    });

    it('a sign-in that finished just before the disable stops the change: 409 signed_in, the old login enabled again, no new user', async () => {
      const s = setup();
      s.pool.before.set('AdminDisableUserCommand', () => { s.pool.users.get(PLACEHOLDER)!.status = 'CONFIRMED'; });
      const err = await s.change().catch((e) => e);
      expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_NOT_AVAILABLE', reason: 'signed_in' });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
      expect(s.calls('AdminCreateUserCommand')).toEqual([]);
      expect(s.lock()).toBeUndefined();
    });

    it('a Cognito failure creating the new login is undone and rethrown', async () => {
      const s = setup();
      s.pool.failOnce.set('AdminCreateUserCommand', Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
      await expect(s.change()).rejects.toMatchObject({ name: 'TooManyRequestsException' });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
      expect(s.lock()).toBeUndefined();
    });

    it('when the new Cognito user cannot be removed, the lock is abandoned with it, and the next attempt removes it before making its own', async () => {
      const s = setup();
      s.table.failNextReissue = cancelled(new Error('throttled'));
      s.pool.failOnce.set('AdminDeleteUserCommand', new Error('network'));
      await expect(s.change()).rejects.toBeInstanceOf(ConflictException);
      const leftover = s.pool.users.get(REAL)!.sub;
      expect(s.lock()).toMatchObject({ status: 'abandoned', newSub: leftover, newEmail: REAL });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });

      const res = await s.change();
      expect(res.userId).not.toBe(leftover);
      expect(s.pool.users.get(REAL)!.sub).toBe(res.userId);
      expect(s.pool.users.has(PLACEHOLDER)).toBe(false);
      expect(s.pool.invites).toEqual([REAL]);
    });

    it('a request that died after creating the new Cognito user (before the lock recorded it) is cleaned up by the next one', async () => {
      const s = setup();
      const startedAt = new Date(Date.now() - 3 * 60_000).toISOString();
      s.table.rows.set(`${T}|LOGIN_REISSUE#u-1`, {
        tenantId: T, entityKey: 'LOGIN_REISSUE#u-1', entityType: 'LOGIN_REISSUE', userId: 'u-1', staffId: 'st-1', newEmail: REAL,
        oldUsername: PLACEHOLDER, status: 'started', token: 'dead', startedAt, oldDisabled: true,
      });
      s.pool.users.get(PLACEHOLDER)!.enabled = false;
      s.pool.users.set(REAL, { sub: 'orphan', status: 'FORCE_CHANGE_PASSWORD', enabled: true, groups: [], createdAt: new Date(Date.now() - 2 * 60_000), attrs: { email: REAL, 'custom:tenantId': T } });

      const res = await s.change();
      expect(res.userId).not.toBe('orphan');
      expect(s.pool.users.get(REAL)!.sub).toBe(res.userId);
      expect(s.pool.users.has(PLACEHOLDER)).toBe(false);
    });

    it('a Cognito user with that email made before the dead attempt started is not its: it stays, and the email is in use', async () => {
      const s = setup();
      s.table.rows.set(`${T}|LOGIN_REISSUE#u-1`, {
        tenantId: T, entityKey: 'LOGIN_REISSUE#u-1', entityType: 'LOGIN_REISSUE', userId: 'u-1', staffId: 'st-1', newEmail: REAL,
        oldUsername: PLACEHOLDER, status: 'started', token: 'dead', startedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      });
      s.pool.users.set(REAL, { sub: 'theirs', status: 'FORCE_CHANGE_PASSWORD', enabled: true, groups: [], createdAt: new Date(Date.now() - 86_400_000), attrs: { email: REAL, 'custom:tenantId': T } });
      const err = await s.change().catch((e) => e);
      expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IN_USE' });
      expect(s.pool.users.get(REAL)).toMatchObject({ sub: 'theirs' });
      expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ enabled: true });
      expect(s.lock()).toBeUndefined();
    });
  });

  describe('one change per login at a time', () => {
    it('a second request while the first is running is 409 LOGIN_EMAIL_CHANGE_IN_PROGRESS, whatever its email; the first completes', async () => {
      const s = setup();
      let second: unknown;
      s.pool.before.set('AdminAddUserToGroupCommand', async () => { second = await s.change().catch((e) => e); });
      const res = await s.change();
      expect((second as ConflictException).getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_IN_PROGRESS' });
      expect(res).toMatchObject({ previousUserId: 'u-1' });
      expect(s.pool.users.get(REAL)!.sub).toBe(res.userId);
      expect(s.calls('AdminCreateUserCommand').filter((c) => c.params.MessageAction === 'SUPPRESS')).toHaveLength(1);
    });

    it('a fresh lock for another email is refused; a stale one is taken over', async () => {
      const s = setup();
      const lock = { tenantId: T, entityKey: 'LOGIN_REISSUE#u-1', entityType: 'LOGIN_REISSUE', userId: 'u-1', staffId: 'st-1', newEmail: 'other@school.edu.np', oldUsername: PLACEHOLDER, status: 'started', token: 't-1' };
      s.table.rows.set(`${T}|LOGIN_REISSUE#u-1`, { ...lock, startedAt: new Date().toISOString() });
      const err = await s.change().catch((e) => e);
      expect(err.getResponse()).toMatchObject({ code: 'LOGIN_EMAIL_CHANGE_IN_PROGRESS' });
      expect(s.calls('AdminDisableUserCommand')).toEqual([]);

      s.table.rows.set(`${T}|LOGIN_REISSUE#u-1`, { ...lock, startedAt: new Date(Date.now() - 3 * 60_000).toISOString() });
      await expect(s.change()).resolves.toMatchObject({ previousUserId: 'u-1' });
    });
  });
});

describe('LoginReissueService.followUp', () => {
  quiet();

  it('when the invitation cannot be sent yet, the change stands and the outbox item retries it', async () => {
    const s = setup();
    const send = s.pool.send.getMockImplementation()!;
    let resends = 0;
    s.pool.send.mockImplementation(async (cmd) => {
      if (cmd.type === 'AdminCreateUserCommand' && cmd.params.MessageAction === 'RESEND' && resends++ === 0) throw new Error('ses down');
      return send(cmd);
    });

    await s.change();
    const item = s.rowsOf('OUTBOX').find((o) => o.kind === LOGIN_REISSUE_FOLLOW_UP)!;
    expect(item).toMatchObject({ status: 'pending', attempts: 1 });
    expect(s.pool.users.has(PLACEHOLDER)).toBe(false);

    await s.svc.followUp(item as never);
    expect(s.pool.invites).toEqual([REAL]);
  });

  it('never deletes an account that took the old username since, and sends nothing to a login that is gone or signed in', async () => {
    const s = setup();
    const item = (payload: Row) => ({ tenantId: T, entityKey: 'OUTBOX#x', kind: LOGIN_REISSUE_FOLLOW_UP, payload }) as never;
    s.pool.users.get(PLACEHOLDER)!.sub = 'someone-new';
    s.pool.users.set(REAL, { sub: 'n-1', status: 'CONFIRMED', enabled: true, groups: [T], createdAt: new Date(), attrs: { email: REAL } });

    await s.svc.followUp(item({ oldUsername: PLACEHOLDER, oldSub: 'u-1', newUsername: REAL, newSub: 'n-1' }));
    expect(s.pool.users.get(PLACEHOLDER)).toMatchObject({ sub: 'someone-new' });
    expect(s.pool.invites).toEqual([]);

    await s.svc.followUp(item({ oldUsername: PLACEHOLDER, oldSub: 'u-1', newUsername: 'moved-again@school.edu.np', newSub: 'n-1' }));
    expect(s.pool.invites).toEqual([]);
  });
});

describe('LoginReissueService.moveStragglers', () => {
  quiet();

  it('moves a row written under the old id after the change; a row it cannot move fails the item so the outbox retries and alarms', async () => {
    const s = setup();
    const res = await s.change();
    const item = s.rowsOf('OUTBOX').find((o) => o.kind === LOGIN_REISSUE_STRAGGLERS)!;
    s.table.rows.set(`${T}|USER#u-1#ROLE#sch-2`, {
      tenantId: T, entityKey: 'USER#u-1#ROLE#sch-2', entityType: 'ROLE_ASSIGNMENT', userId: 'u-1', schoolId: 'sch-2', role: 'Teacher', gsi3sk: 'ROLE#Teacher#USER#u-1', version: 1,
    });
    await s.svc.moveStragglers(item as never);
    expect(s.table.rows.has(`${T}|USER#u-1#ROLE#sch-2`)).toBe(false);
    expect(s.table.rows.get(`${T}|USER#${res.userId}#ROLE#sch-2`)).toMatchObject({ userId: res.userId, gsi3sk: `ROLE#Teacher#USER#${res.userId}` });

    s.table.rows.set(`${T}|USER#u-1`, { tenantId: T, entityKey: 'USER#u-1', entityType: 'USER', userId: 'u-1', lastActiveAt: 'x' });
    await expect(s.svc.moveStragglers(item as never)).rejects.toThrow('1 row(s) still under the old user id');
    expect(s.table.rows.has(`${T}|USER#u-1`)).toBe(true);
  });
});

describe('PATCH /staff/:staffId/account', () => {
  quiet();
  const KEY = '550e8400-e29b-41d4-a716-446655440000';
  const dto = () => ({ action: 'change_email', email: REAL, reason: 'typo' }) as never;
  const req = { headers: { authorization: 'Bearer j' } } as never;
  const tenant = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin' } as never;

  function controller() {
    const s = setup();
    const idempotency = new IdempotencyService(s.table as never);
    const reissue = { changeStaffLoginEmail: jest.fn((staffId: string, body: never, context: never) => s.svc.changeStaffLoginEmail(staffId, body, context)) };
    const c = new StaffController({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, idempotency, reissue as never);
    return { c, s, reissue };
  }

  it('an Idempotency-Key is required', async () => {
    const { c } = controller();
    const err = await c.changeStaffLoginEmail('st-1', dto(), tenant, req).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
  });

  it('a replay of the same key returns the first response without running again', async () => {
    const { c, reissue } = controller();
    const first = await c.changeStaffLoginEmail('st-1', dto(), tenant, req, KEY);
    await expect(c.changeStaffLoginEmail('st-1', dto(), tenant, req, KEY)).resolves.toEqual(first);
    expect(reissue.changeStaffLoginEmail).toHaveBeenCalledTimes(1);
  });

  it('the same key for another staff member is 409 IDEMPOTENCY_KEY_REUSE_WITH_DIFFERENT_BODY; a key still running is 409 IDEMPOTENCY_KEY_IN_PROGRESS', async () => {
    const { c, s } = controller();
    await c.changeStaffLoginEmail('st-1', dto(), tenant, req, KEY);
    const reused = await c.changeStaffLoginEmail('st-2', dto(), tenant, req, KEY).catch((e) => e);
    expect(reused).toBeInstanceOf(ConflictException);
    expect(reused.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSE_WITH_DIFFERENT_BODY' });

    const running = 'aaaaaaaa-0000-4000-8000-000000000009';
    const reservation = [...s.table.rows.values()].find((r) => r.entityType === 'IDEMPOTENCY_KEY')!;
    s.table.rows.set(`${T}|IDEMPOTENCY#${running}`, { ...reservation, entityKey: reservation.entityKey.replace(KEY, running), idempotencyKey: running, status: 'in_progress', cachedResponse: undefined });
    const err = await c.changeStaffLoginEmail('st-1', dto(), tenant, req, running).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_IN_PROGRESS' });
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
