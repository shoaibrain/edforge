import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { buildPlan, openUses, parseArgs, restore, run, TABLES, type Args, type Deps, type Row } from './retire-login';

const T = '00000000-0000-4000-8000-000000000001';
const OLD = '00000000-0000-4000-8000-000000000002';
const KEEP = '00000000-0000-4000-8000-000000000003';

const row = (entityKey: string, entityType: string, more: Record<string, unknown> = {}): Row => ({ tenantId: T, entityKey, entityType, ...more });
const oldUser = (more: Record<string, unknown> = {}) => row(`USER#${OLD}`, 'USER', { userId: OLD, status: 'inactive', cognitoUsername: 'second@example.edu', version: 3, ...more });
const keepUser = row(`USER#${KEEP}`, 'USER', { userId: KEEP, status: 'active', previousUserIds: ['earlier'] });
const identity = (...more: Row[]) => [
  oldUser(),
  keepUser,
  row(`USER#${OLD}#LOGIN#1`, 'LOGIN', { userId: OLD }),
  row('SESSION#s1', 'SESSION', { userId: OLD }),
  row('AUDIT#PEOPLE#x', 'PEOPLE_AUDIT', { actor: { userId: OLD } }),
  row('STAFF#s', 'STAFF', { userId: KEEP, updatedBy: OLD }),
  row('AUDIT#PEOPLE#switch', 'PEOPLE_AUDIT', { action: 'STAFF_LOGIN_SWITCHED', before: { userId: OLD }, after: { userId: KEEP } }),
  ...more,
];
const planOf = (rows: Row[], other: Row[] = [], accept: string[] = []) =>
  buildPlan({ [TABLES.identity]: rows, [TABLES.academics]: other }, { oldId: OLD, keepId: KEEP, accept });

describe('retire-login plan', () => {
  it('deletes only the login\'s own rows and counts stamps as history', () => {
    const plan = planOf(identity());
    expect(plan.refusals).toEqual([]);
    expect(plan.open).toEqual({});
    expect(plan.own.map((r) => r.entityKey).sort()).toEqual(['SESSION#s1', `USER#${OLD}`, `USER#${OLD}#LOGIN#1`]);
    expect(Object.keys(plan.history)).toHaveLength(2);
    expect(plan.history[`${TABLES.identity} PEOPLE_AUDIT`]).toBe(2);
  });

  it.each([
    ['still active', [oldUser({ status: 'active' })], 'not disabled'],
    ['still on a staff record', [oldUser({ staffId: 's' })], 'staff record'],
    ['named by a staff record', [oldUser(), row('STAFF#other', 'STAFF', { userId: OLD })], 'staff record'],
    ['a parent login', [oldUser(), row(`USER#${OLD}#ROLE#sch`, 'ROLE_ASSIGNMENT', { grants: [{ role: 'Parent' }] })], 'parent or student'],
    ['a student login', [oldUser({ studentLoginFor: 'st' })], 'parent or student'],
  ])('refuses a login that is %s', (_name, rows, reason) => {
    expect(planOf([...rows, keepUser]).refusals.join()).toContain(reason);
  });

  it('refuses when the login to keep is not active', () => {
    expect(planOf([oldUser(), { ...keepUser, status: 'disabled' }]).refusals.join()).toContain('login to keep');
  });

  it('refuses a keep login no staff record was switched to', () => {
    expect(planOf([oldUser(), keepUser]).refusals.join()).toContain('switched from the old login');
  });

  it('finds a parent link in the academics table and never accepts it', () => {
    const link = [row(`GUARDIAN_LINK#${OLD}#st`, 'GUARDIAN_LINK', { userId: OLD })];
    const plan = planOf(identity(), link, ['GUARDIAN_LINK.userId']);
    expect(plan.refusals.join()).toContain('parent or student');
    expect(plan.open).toEqual({ 'GUARDIAN_LINK.userId': 1 });
  });

  it('counts stamps on unfinished work as still in use', () => {
    expect(openUses(row('S', 'EXAM_SCORE_SHEET', { state: 'submitted', submittedBy: OLD }), OLD)).toEqual(['EXAM_SCORE_SHEET.submittedBy']);
    expect(openUses(row('S', 'EXAM_SCORE_SHEET', { state: 'locked', submittedBy: OLD }), OLD)).toEqual([]);
    expect(openUses(row('N', 'NOTICE', { status: 'draft', createdBy: OLD }), OLD)).toEqual(['NOTICE.createdBy']);
  });

  it('changes the code when another row comes under an accepted use', () => {
    const slot = (n: number) => row(`PTM#SLOT#${n}`, 'PTM_SLOT', { teacherUserId: OLD });
    const code = (rows: Row[]) => planOf(identity(), rows, ['PTM_SLOT.teacherUserId']).code;
    expect(code([slot(1)])).not.toBe(code([slot(1), slot(2)]));
  });

  it('stops on live work and on an id it only finds in a key, until each is accepted', () => {
    const other = [
      row('SCHOOL#a#PTM#p#SLOT#1', 'PTM_SLOT', { teacherUserId: OLD, updatedBy: OLD }),
      row('MONEY#1', 'MONEY_REQUEST', { requestedBy: OLD, status: 'pending' }),
      row(`OFFICE_WATCH#${OLD}`, 'OFFICE_WATCH'),
    ];
    expect(planOf(identity(), other).open).toEqual({ 'PTM_SLOT.teacherUserId': 1, 'MONEY_REQUEST.requestedBy': 1, 'OFFICE_WATCH.key': 1 });
    expect(planOf(identity(), other, ['PTM_SLOT.teacherUserId', 'MONEY_REQUEST.requestedBy', 'OFFICE_WATCH.key']).open).toEqual({});
  });

  it('sees ids inside lists and map keys', () => {
    expect(openUses(row('C', 'CONV', { parties: [`staff:${OLD}`] }), OLD)).toEqual(['CONV.parties[]']);
    expect(openUses(row('C', 'CONV', { reads: { [OLD]: 1 } }), OLD)).toEqual(['CONV.reads.{key}']);
  });

  it('refuses the same login twice', () => {
    expect(() => parseArgs(['--tenant', T, '--old', OLD, '--keep', OLD, '--backup-dir', 'x'])).toThrow('same login');
  });
});

describe('retire-login run', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'retire-'));
  const fake = (rows: Row[], account: { sub?: string } = {}) => {
    const sent: Array<{ name: string; input: any }> = [];
    const db = {
      send: async (command: any) => {
        const name = command.constructor.name;
        sent.push({ name, input: command.input });
        if (name === 'QueryCommand') return { Items: command.input.TableName === TABLES.identity ? rows.map((r) => marshall(r)) : [] };
        return { Items: [] };
      },
    };
    const cognito = {
      send: async (command: any) => {
        const name = command.constructor.name;
        sent.push({ name, input: command.input });
        if (name !== 'AdminGetUserCommand') return {};
        return { UserAttributes: [{ Name: 'sub', Value: account.sub ?? OLD }, { Name: 'custom:tenantId', Value: T }] };
      },
    };
    const deps = { db, cognito, userPoolId: 'pool', log: () => undefined } as unknown as Deps;
    return { deps, sent };
  };
  const args = (backupDir: string, apply?: string): Args => ({ tenantId: T, oldId: OLD, keepId: KEEP, backupDir, accept: [], apply });
  const writes = (sent: Array<{ name: string }>) => sent.map((s) => s.name).filter((n) => /Delete|Put|Update|Transact|Disable/.test(n));

  it('writes nothing on a preview or with a stale code', async () => {
    const { deps, sent } = fake(identity());
    await run(args(dir()), deps);
    await expect(run(args(dir(), 'stale'), deps)).rejects.toThrow('changed since');
    expect(writes(sent)).toEqual([]);
  });

  it('leaves everything alone when the sign-in account is someone else\'s', async () => {
    const { deps, sent } = fake(identity(), { sub: 'another' });
    const { code } = await run(args(dir()), deps);
    await expect(run(args(dir(), code), deps)).rejects.toThrow('not this login');
    expect(writes(sent)).toEqual([]);
  });

  it('backs up, swaps the USER row for an alias in one transaction, then deletes the sign-in account', async () => {
    const backupDir = dir();
    const { deps, sent } = fake(identity());
    const { code } = await run(args(backupDir), deps);
    await run(args(backupDir, code), deps);

    expect(writes(sent)).toEqual(['TransactWriteItemsCommand', 'DeleteItemCommand', 'DeleteItemCommand', 'AdminDisableUserCommand', 'AdminDeleteUserCommand', 'UpdateItemCommand']);
    const items = sent.find((s) => s.name === 'TransactWriteItemsCommand')!.input.TransactItems;
    expect(unmarshall(items[0].Delete.Key).entityKey).toBe(`USER#${OLD}`);
    expect(unmarshall(items[1].Put.Item)).toMatchObject({ entityKey: `USER_ALIAS#${OLD}`, userId: KEEP });
    expect(unmarshall(items[2].Update.ExpressionAttributeValues)[':ids']).toEqual([OLD, 'earlier']);
    expect(unmarshall(items[3].Put.Item)).toMatchObject({ action: 'USER_PURGED', target: { id: OLD } });

    const file = path.join(backupDir, fs.readdirSync(backupDir)[0]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const { deps: again, sent: undone } = fake([]);
    await restore(file, again.db, () => undefined);
    // The USER row and its login history, never the session.
    expect(undone.filter((s) => s.name === 'PutItemCommand')).toHaveLength(2);
  });

  it('finishes a stopped run without writing a second backup, and will not restore a file with no login', async () => {
    const backupDir = dir();
    const stopped = [
      { ...keepUser, previousUserIds: [OLD, 'earlier'] },
      row(`USER_ALIAS#${OLD}`, 'USER_ALIAS', { userId: KEEP, cognitoUsername: 'second@example.edu' }),
      row(`USER#${OLD}#LOGIN#1`, 'LOGIN', { userId: OLD }),
    ];
    const { deps, sent } = fake(stopped);
    await run(args(backupDir, 'resume'), deps);
    expect(writes(sent)).toEqual(['DeleteItemCommand', 'AdminDisableUserCommand', 'AdminDeleteUserCommand', 'UpdateItemCommand']);
    expect(fs.readdirSync(backupDir)).toEqual([]);

    const empty = path.join(backupDir, 'empty.json');
    fs.writeFileSync(empty, JSON.stringify({ tenantId: T, oldId: OLD, keepId: KEEP, rows: [], keepBefore: keepUser }));
    const { deps: again, sent: undone } = fake([]);
    await expect(restore(empty, again.db, () => undefined)).rejects.toThrow('no login to restore');
    expect(undone).toEqual([]);
  });
});
