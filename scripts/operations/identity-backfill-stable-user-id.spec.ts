import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyPlan,
  listPoolUsers,
  parseArgs,
  planBackfill,
  STABLE_USER_ID_ATTRIBUTE,
  undoRun,
} from './identity-backfill-stable-user-id';

describe('identity-backfill-stable-user-id', () => {
  it('sets the attribute to the sub only where it is missing, and never changes a value', () => {
    const plan = planBackfill([
      { username: 'a', sub: 's-a' },
      { username: 'b', sub: 's-b', stableId: 's-b' },
      { username: 'c', sub: 's-c', stableId: 'older' },
      { username: 'd' },
      { username: 'e', sub: 's-e', stableId: ' ' },
    ]);
    expect(plan.set).toEqual([{ username: 'a', value: 's-a' }, { username: 'e', value: 's-e' }]);
    expect(plan.skipped).toEqual([
      { username: 'b', reason: 'already-set' },
      { username: 'c', reason: 'differs' },
      { username: 'd', reason: 'no-sub' },
    ]);
  });

  it('is a dry run unless --apply, and needs a pool and region', () => {
    expect(parseArgs(['--user-pool-id', 'p', '--region', 'r'], {}).apply).toBe(false);
    expect(() => parseArgs(['--region', 'r'], {})).toThrow(/--user-pool-id/);
    expect(() => parseArgs(['--user-pool-id', '--region', 'r'], {})).toThrow(/Missing value/);
    expect(() => parseArgs(['--user-pool-id', 'p', '--region', 'r', '--apply', '--undo', 'x'], {})).toThrow(/not both/);
  });

  it('reads every page of the pool', async () => {
    const pages = [
      { Users: [{ Username: 'a', Attributes: [{ Name: 'sub', Value: 's-a' }] }], PaginationToken: 't' },
      { Users: [{ Username: 'b', Attributes: [{ Name: 'sub', Value: 's-b' }, { Name: STABLE_USER_ID_ATTRIBUTE, Value: 's-b' }] }] },
    ];
    const cognito = { send: jest.fn(async () => pages.shift()) };
    expect(await listPoolUsers(cognito, 'p')).toEqual([
      { username: 'a', sub: 's-a', stableId: undefined },
      { username: 'b', sub: 's-b', stableId: 's-b' },
    ]);
  });

  it('logs exactly what it set, and undo removes only those, on the same pool', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sid-'));
    const logFile = path.join(dir, 'run.json');
    const sent: any[] = [];
    const cognito = { send: jest.fn(async (c: any) => { sent.push(c.input); return {}; }) };
    const log = await applyPlan(cognito, 'p', { set: [{ username: 'a', value: 's-a' }], skipped: [] }, logFile);
    expect(sent).toEqual([{ UserPoolId: 'p', Username: 'a', UserAttributes: [{ Name: STABLE_USER_ID_ATTRIBUTE, Value: 's-a' }] }]);
    expect(JSON.parse(fs.readFileSync(logFile, 'utf8')).set).toEqual(log.set);
    expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    await expect(undoRun(cognito, 'other', log)).rejects.toThrow(/not other/);
    expect(await undoRun(cognito, 'p', log)).toBe(1);
    expect(sent[1]).toEqual({ UserPoolId: 'p', Username: 'a', UserAttributeNames: [STABLE_USER_ID_ATTRIBUTE] });
  });
});
