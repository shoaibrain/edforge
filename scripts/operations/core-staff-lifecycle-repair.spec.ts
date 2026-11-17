import { InvokeCommand } from '@aws-sdk/client-lambda';
import {
  assertTenant,
  exitCode,
  lambdaInvoke,
  parseArgs,
  readReviewedList,
  runRepair,
  splitCsvLine,
  summarize,
  type Invoke,
} from './core-staff-lifecycle-repair';
import { CSV_HEADER, csvRow } from './core-iam-reconcile';

const T = 'tenant-a';
const csv = (rows: (string | undefined)[][]) => [csvRow(CSV_HEADER), ...rows.map(csvRow)].join('\n') + '\n';

describe('core staff lifecycle repair (CORE-6.B10)', () => {
  describe('parseArgs', () => {
    const base = ['--tenant', T, '--region', 'r', '--list', '/tmp/x.csv'];
    it('dry run by default, with the basic tier names', () => {
      expect(parseArgs(base)).toEqual({
        tenant: T, region: 'r', list: '/tmp/x.csv', identityTable: 'edforge-identity-basic', jobsFunction: 'edforge-identity-basic-jobs',
        apply: false, confirm: undefined, production: false,
      });
    });
    it('needs tenant, region and list; --apply needs --confirm', () => {
      expect(() => parseArgs(['--region', 'r', '--list', 'x'])).toThrow('--tenant');
      expect(() => parseArgs(['--tenant', T, '--list', 'x'])).toThrow('--region');
      expect(() => parseArgs(['--tenant', T, '--region', 'r'])).toThrow('--list');
      expect(() => parseArgs([...base, '--apply'])).toThrow('--confirm');
      expect(parseArgs([...base, '--apply', '--confirm', 'Demo', '--production'])).toMatchObject({ apply: true, confirm: 'Demo', production: true });
    });
  });

  describe('assertTenant', () => {
    it('needs METADATA with a tenantTag, even for a dry run', () => {
      expect(() => assertTenant(undefined, { apply: false, production: false })).toThrow('METADATA');
      expect(() => assertTenant({ name: 'Demo' }, { apply: false, production: false })).toThrow('tenantTag');
      expect(() => assertTenant({ name: 'Demo', tenantTag: 'pilot' }, { apply: false, production: false })).not.toThrow();
    });
    it('--apply needs the exact tenant name, and --production for a production tenant', () => {
      expect(() => assertTenant({ name: 'Demo', tenantTag: 'pilot' }, { apply: true, confirm: 'demo', production: false })).toThrow('--confirm');
      expect(() => assertTenant({ name: 'Demo', tenantTag: 'production' }, { apply: true, confirm: 'Demo', production: false })).toThrow('--production');
      expect(() => assertTenant({ name: 'Demo', tenantTag: 'production' }, { apply: true, confirm: 'Demo', production: true })).not.toThrow();
    });
  });

  describe('readReviewedList', () => {
    it('reads the R3 and R6 rows of a reconcile CSV, once per staff member', () => {
      const text = csv([
        ['R3_ACTIVE_ROLE_ENDED_STAFF', T, 'u1', 's1', '', '', 'A', 'Teacher'],
        ['R3_ACTIVE_ROLE_ENDED_STAFF', T, 'u1', 's1', '', '', 'B', 'Teacher'],
        ['R6_ENDED_STAFF_LOGIN_ENABLED', T, 'u2', 's2', '', '', '', 'cognito'],
        ['R12_TENANT_ADMIN', T, 'u3', '', '', '', '', 'no-staff;signed-in;active'],
        ['R5_USER_NOT_PARENT_AT_SCHOOL', T, 'u4', '', 'st1', 'g1', 'A', 'Teacher+Admin, "x"'],
      ]);
      expect(readReviewedList(text, T)).toEqual({ staffIds: ['s1', 's2'], rows: 5, ignored: 2 });
    });
    it('refuses a row for another tenant, a repair row without a staff id, or a file that is not the reconcile CSV', () => {
      expect(() => readReviewedList(csv([['R6_ENDED_STAFF_LOGIN_ENABLED', 'tenant-b', 'u', 's', '', '', '', '']]), T)).toThrow('another tenant');
      expect(() => readReviewedList(csv([['R3_ACTIVE_ROLE_ENDED_STAFF', T, 'u', '', '', '', '', '']]), T)).toThrow('no staffId');
      expect(() => readReviewedList('staffId\ns1\n', T)).toThrow('"code"');
      expect(() => readReviewedList('', T)).toThrow('empty');
    });
    it('splits quoted cells the way the reconcile CSV writes them', () => {
      expect(splitCsvLine('a,"b,c","d ""e""",')).toEqual(['a', 'b,c', 'd "e"', '']);
    });
  });

  describe('runRepair', () => {
    it('asks the jobs function once per staff member and counts outcomes, skips and effect kinds', async () => {
      const invoke = jest.fn<ReturnType<Invoke>, Parameters<Invoke>>(async (job) => {
        if (job.staffId === 's3') return { ok: false, code: 'STAFF_EMPLOYMENT_NOT_ENDED', status: 409, retryable: false };
        return { ok: true, outcome: job.dryRun ? 'planned' : 'applied', effects: job.staffId === 's1' ? ['end_assignment', 'remove_staff_grant', 'disable_login'] : ['disable_login'] };
      });
      const sum = await runRepair(T, ['s1', 's2', 's3'], true, invoke);
      expect(invoke.mock.calls.map(([j]) => j)).toEqual(['s1', 's2', 's3'].map((staffId) => ({ version: 1, command: 'repairStaffLifecycle', tenantId: T, staffId, dryRun: true })));
      expect(sum).toEqual({
        staff: 3, planned: 2, applied: 0, failed: 0, skipped: { STAFF_EMPLOYMENT_NOT_ENDED: 1 },
        effects: { end_assignment: 1, remove_staff_grant: 1, disable_login: 2 },
      });
      expect(exitCode(sum, false)).toBe(2);
      const applied = await runRepair(T, ['s1'], false, invoke);
      expect(applied).toMatchObject({ applied: 1, planned: 0 });
      expect(exitCode(applied, true)).toBe(0);
    });

    it('a thrown or retryable failure is counted and the run goes on; any failure exits 1', async () => {
      const invoke: Invoke = jest.fn()
        .mockRejectedValueOnce(new Error('function error'))
        .mockResolvedValueOnce({ ok: false, code: 'HTTP_500', status: 500, retryable: true })
        .mockResolvedValueOnce({ ok: true, outcome: 'applied', effects: [] });
      const sum = await runRepair(T, ['s1', 's2', 's3'], false, invoke);
      expect(sum).toMatchObject({ failed: 2, applied: 1 });
      expect(exitCode(sum, true)).toBe(1);
    });

    it('nothing to repair exits 0', async () => {
      expect(exitCode(await runRepair(T, [], true, jest.fn()), false)).toBe(0);
    });
  });

  it('the summary carries no identifiers', async () => {
    const list = readReviewedList(csv([['R6_ENDED_STAFF_LOGIN_ENABLED', T, 'user-secret', 'staff-secret', '', '', '', 'cognito']]), T);
    const sum = await runRepair(T, list.staffIds, false, async () => ({ ok: true, outcome: 'applied', effects: ['end_sessions', 'disable_login'] }));
    const out = summarize(sum, list, true).join('\n');
    expect(out).toBe(['mode=apply list-rows=1 ignored-rows=0 staff=1', 'applied=1 failed=0', 'effect disable_login=1', 'effect end_sessions=1'].join('\n'));
    expect(out).not.toMatch(/secret|tenant-a/);
  });

  describe('lambdaInvoke', () => {
    const job = { version: 1 as const, command: 'repairStaffLifecycle' as const, tenantId: T, staffId: 's1', dryRun: true };
    it('invokes the named function with the job and returns its result', async () => {
      const send = jest.fn().mockResolvedValue({ Payload: Buffer.from(JSON.stringify({ ok: true, outcome: 'planned', effects: [] })) });
      await expect(lambdaInvoke({ send } as never, 'edforge-identity-basic-jobs')(job)).resolves.toEqual({ ok: true, outcome: 'planned', effects: [] });
      const cmd = send.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(InvokeCommand);
      expect(cmd.input.FunctionName).toBe('edforge-identity-basic-jobs');
      expect(JSON.parse(Buffer.from(cmd.input.Payload).toString())).toEqual(job);
    });
    it('a function error throws', async () => {
      const send = jest.fn().mockResolvedValue({ FunctionError: 'Unhandled', Payload: Buffer.from('{}') });
      await expect(lambdaInvoke({ send } as never, 'f')(job)).rejects.toThrow('Unhandled');
    });
  });
});
