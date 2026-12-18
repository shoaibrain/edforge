import { BadRequestException } from '@nestjs/common';
import { createdByJob, ImportUndoService } from './import-undo.service';

const T = 'tenant-1';
const SCHOOL = '11111111-1111-4111-8111-111111111111';
const ctx = { tenantId: T, userId: 'op-1', email: 'op@x', role: 'TenantAdmin', jwtToken: 'jwt' } as any;
const job = (over: object = {}) => ({
  jobId: 'job-1', schoolId: SCHOOL, status: 'succeeded', importSource: 'generic', createdBy: 'op-1',
  createdAt: '2026-12-16T10:00:00.000Z', completedAt: '2026-12-16T10:05:00.000Z', updatedAt: '2026-12-16T10:05:00.000Z',
  rowOutcomes: [
    { row: 1, outcome: 'new', reasons: [], studentId: 's1' },
    { row: 2, outcome: 'skip', reasons: [], studentId: 'old' },
    { row: 3, outcome: 'new', reasons: [], studentId: 's3' },
    { row: 4, outcome: 'fix', reasons: [] },
  ],
  rowOutcomesTruncated: false,
  ...over,
});
const student = (id: string, over: object = {}) => ({ studentId: id, primarySchoolId: SCHOOL, createdBy: 'op-1', createdAt: '2026-12-16T10:01:00.000Z', status: 'active', ...over });

/** `records` maps a GSI2 partition key to the rows under it. */
function harness(opts: { job?: object; students?: Record<string, object | undefined>; records?: Record<string, object[]>; invoices?: unknown[]; invoicePage?: object; accounts?: unknown[]; financeDown?: boolean; deleteFails?: string } = {}) {
  const records = opts.records ?? {};
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      const id = key.split('#').pop()!;
      return opts.students && id in opts.students ? opts.students[id] : student(id);
    }),
    queryGSIFilled: jest.fn(async (_c: unknown, _i: string, pk: string, sk?: string) => {
      const items = (records[pk] ?? []).filter((r: any) => !sk || String(r.sk ?? '').startsWith(sk));
      return { items, hasMore: false };
    }),
  };
  const jobs = { getGeneric: jest.fn().mockResolvedValue(job(opts.job)) };
  const students = { deleteStudent: jest.fn(async (id: string) => { if (id === opts.deleteFails) throw new Error('Cannot deactivate'); }) };
  const http = {
    get: jest.fn(async (url: string) => {
      if (opts.financeDown) throw new Error('503');
      return url.includes('/invoices?') ? { data: { items: opts.invoices ?? [], ...opts.invoicePage } } : { data: { items: opts.accounts ?? [] } };
    }),
  };
  const svc = new ImportUndoService(ddb as any, jobs as any, students as any, http as any);
  return { svc, ddb, students, http };
}

describe('createdByJob', () => {
  it('needs the job\'s school, user and time window', () => {
    expect(createdByJob(student('s'), job() as any)).toBe(true);
    expect(createdByJob(student('s', { primarySchoolId: 'other' }), job() as any)).toBe(false);
    expect(createdByJob(student('s', { createdBy: 'someone' }), job() as any)).toBe(false);
    expect(createdByJob(student('s', { createdAt: '2026-12-16T09:59:59.000Z' }), job() as any)).toBe(false);
    expect(createdByJob(student('s', { createdAt: '2026-12-16T10:05:01.000Z' }), job() as any)).toBe(false);
  });
});

describe('ImportUndoService.undo', () => {
  it('a dry run lists only the rows the job created and removes nothing', async () => {
    const h = harness();
    const res = await h.svc.undo('job-1', { schoolId: SCHOOL, dryRun: true }, ctx);
    expect(res.rows.map((r) => [r.row, r.studentId, r.outcome])).toEqual([[1, 's1', 'remove'], [3, 's3', 'remove']]);
    expect(res).toMatchObject({ dryRun: true, removed: 0, counts: { remove: 2, keep: 0, skip: 0 }, outcomesTruncated: false });
    expect(h.students.deleteStudent).not.toHaveBeenCalled();
  });

  it('removes clean students through the one-student removal', async () => {
    const h = harness();
    const res = await h.svc.undo('job-1', { schoolId: SCHOOL }, ctx);
    expect(res.removed).toBe(2);
    expect(h.students.deleteStudent.mock.calls.map((c) => c[0])).toEqual(['s1', 's3']);
  });

  it('keeps a student with attendance, marks, exam records or money, naming each reason', async () => {
    const records = {
      [`TENANT#${T}#STUDENT#s1`]: [{ sk: 'SCH_ATTEND#2026-12-16' }],
      s1: [{ sk: 'GRADE#y#t#c' }, { sk: 'ENROLLMENT#y', enrollmentId: 'e1' }],
      'student#s1': [{ sk: 'exam-score#y' }],
      [`tenant#${T}#enrollment#e1`]: [{ entityType: 'INTERNAL_ASSESSMENT' }, { entityType: 'EXTERNAL_EXAM_REGISTRATION' }],
    };
    const h = harness({ records, invoices: [{ id: 'inv' }] });
    const res = await h.svc.undo('job-1', { schoolId: SCHOOL }, ctx);
    const s1 = res.rows.find((r) => r.studentId === 's1')!;
    expect(s1.outcome).toBe('keep');
    expect([...new Set(s1.reasons.map((r) => r.code))]).toEqual(['has_attendance', 'has_marks', 'has_exam_records', 'has_money']);
    expect(h.students.deleteStudent).not.toHaveBeenCalledWith('s1', expect.anything());
  });

  it('treats a balance, a payment or previous dues as money, and an empty account as none', async () => {
    for (const [account, outcome] of [[{ balance: 0, totalPaid: 0 }, 'remove'], [{ balance: 1500 }, 'keep'], [{ totalPaid: 10 }, 'keep'], [{ openingBalance: 0 }, 'keep']] as const) {
      const res = await harness({ accounts: [account] }).svc.undo('job-1', { schoolId: SCHOOL, dryRun: true }, ctx);
      expect(res.rows[0].outcome).toBe(outcome);
    }
  });

  it('keeps every student when finance cannot be asked or a check runs out of budget', async () => {
    const down = await harness({ financeDown: true }).svc.undo('job-1', { schoolId: SCHOOL }, ctx);
    expect(down.rows.every((r) => r.outcome === 'keep' && r.reasons[0].code === 'money_unchecked')).toBe(true);
    for (const invoicePage of [{ hasMore: true }, { partial: true }]) {
      const cut = await harness({ invoicePage }).svc.undo('job-1', { schoolId: SCHOOL }, ctx);
      expect(cut.rows.every((r) => r.outcome === 'keep' && r.reasons[0].code === 'money_unchecked')).toBe(true);
      expect(cut.removed).toBe(0);
    }
    const h = harness();
    h.ddb.queryGSIFilled.mockResolvedValueOnce({ items: [], hasMore: false, partial: true } as never);
    const res = await h.svc.undo('job-1', { schoolId: SCHOOL, dryRun: true }, ctx);
    expect(res.rows[0].reasons.map((r) => r.code)).toEqual(['check_incomplete']);
  });

  it('skips a student already removed, keeps one not created by the job, and reports a failed removal', async () => {
    const h = harness({ students: { s1: student('s1', { status: 'inactive' }), s3: student('s3', { createdBy: 'someone' }) } });
    const res = await h.svc.undo('job-1', { schoolId: SCHOOL }, ctx);
    expect(res.rows.map((r) => [r.outcome, r.reasons[0]?.code])).toEqual([['skip', 'already_removed'], ['keep', 'not_created_by_job']]);
    const failing = await harness({ deleteFails: 's3' }).svc.undo('job-1', { schoolId: SCHOOL }, ctx);
    expect(failing.rows[1]).toMatchObject({ outcome: 'keep', reasons: [{ code: 'remove_failed' }] });
    expect(failing.removed).toBe(1);
  });

  it('works through the job in pages and reports a truncated job row', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ row: i + 1, outcome: 'new', reasons: [], studentId: `s${i + 1}` })).reverse();
    const h = harness({ job: { rowOutcomes: many, rowOutcomesTruncated: true } });
    const first = await h.svc.undo('job-1', { schoolId: SCHOOL, dryRun: true }, ctx);
    expect(first.rows).toHaveLength(25);
    expect(first).toMatchObject({ nextFromRow: 26, outcomesTruncated: true });
    const second = await h.svc.undo('job-1', { schoolId: SCHOOL, dryRun: true, fromRow: 26 }, ctx);
    expect(second.rows.map((r) => r.row)).toEqual([26, 27, 28, 29, 30]);
    expect(second.nextFromRow).toBeUndefined();
  });

  it('refuses a job that is still running', async () => {
    await expect(harness({ job: { status: 'running' } }).svc.undo('job-1', { schoolId: SCHOOL }, ctx)).rejects.toBeInstanceOf(BadRequestException);
  });
});
