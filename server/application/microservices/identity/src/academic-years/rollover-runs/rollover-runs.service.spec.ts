/**
 * #1944 ROLL-1/2/4 — the rollover run record, its resume, step reports and undo.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { RolloverRunsService, STEP_BUDGET_MS, UNDO_WINDOW_MS, seedHolidayBodies } from './rollover-runs.service';
import { RolloverRunKeys, deriveRunStatus, initialSteps } from './rollover-run.entity';
import { rolloverSessionId } from '../academic-years.service';
import type { RequestContext } from '../../common/entities/base.entity';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const SOURCE = 'year-2083';
const TARGET = 'year-2084';
const ctx: RequestContext = { tenantId: TENANT, userId: 'u1', email: 'a@b.c', globalRole: 'TenantAdmin', jwtToken: 'j' };

type Row = Record<string, any>;

function conditionHolds(row: Row | undefined, cond: string | undefined, names: Record<string, string> = {}, values: Record<string, any> = {}): boolean {
  if (!cond) return true;
  return cond.split(' AND ').every((part) => {
    const p = part.trim();
    if (p === 'attribute_not_exists(entityKey)') return !row;
    if (p === 'attribute_exists(entityKey)') return !!row;
    const m = /^(#?\w+) = (:\w+)$/.exec(p);
    if (!m) throw new Error(`unsupported condition ${p}`);
    const field = names[m[1]] ?? m[1];
    return !!row && row[field] === values[m[2]];
  });
}

const ccf = () => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });

function harness(opts: { clockStart?: number } = {}) {
  const rows = new Map<string, Row>();
  let now = opts.clockStart ?? Date.parse('2027-04-01T00:00:00Z');
  const clock = { now: () => now };
  const advance = (ms: number) => { now += ms; };

  // jest.setup.js mocks the lib-dynamodb commands as `{ type, params }`.
  const client = {
    send: jest.fn(async (cmd: { type?: string; params?: Record<string, any> }) => {
      const input = cmd.params ?? {};
      if (cmd.type === 'PutCommand') {
        const { Item, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues } = input;
        if (!conditionHolds(rows.get(Item.entityKey), ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues)) throw ccf();
        rows.set(Item.entityKey, structuredClone(Item));
        return {};
      }
      if (cmd.type === 'DeleteCommand') {
        const { Key, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues } = input;
        if (!conditionHolds(rows.get(Key.entityKey), ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues)) throw ccf();
        rows.delete(Key.entityKey);
        return {};
      }
      throw new Error(`unexpected command ${cmd.type}`);
    }),
  };
  const ddb: Record<string, any> = {
    getClient: jest.fn().mockResolvedValue(client),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (rows.has(key) ? structuredClone(rows.get(key)) : null)),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string, _f?: string, values?: Record<string, unknown>) => ({
      items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix)
        && (!values?.[':entityType'] || r.entityType === values[':entityType'])
        && (!values?.[':yearId'] || r.academicYearId === values[':yearId'])).map((r) => structuredClone(r)),
      hasMore: false,
    })),
    transactWrite: jest.fn(async (_c: unknown, items: Array<Record<string, any>>) => {
      for (const it of items) {
        const op = it.Put ?? it.Delete;
        const key = it.Put ? it.Put.Item.entityKey : it.Delete.Key.entityKey;
        if (!conditionHolds(rows.get(key), op.ConditionExpression, op.ExpressionAttributeNames, op.ExpressionAttributeValues)) {
          throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
        }
      }
      for (const it of items) {
        if (it.Put) rows.set(it.Put.Item.entityKey, structuredClone(it.Put.Item));
        else rows.delete(it.Delete.Key.entityKey);
      }
    }),
    batchWriteItems: jest.fn(async (_c: unknown, reqs: Array<Record<string, any>>) => {
      for (const r of reqs) rows.delete(r.DeleteRequest.Key.entityKey);
    }),
  };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };

  const put = (row: Row) => rows.set(row.entityKey, { version: 1, ...row });
  const yearKey = `SCHOOL#${SCHOOL}#YEAR#${TARGET}`;
  const termKey = (id: string) => `SCHOOL#${SCHOOL}#YEAR#${TARGET}#TERM#${id}`;
  let yearFails = 0;

  /** Stand-in for the existing year rollover: writes the year, two terms and one bell clone. */
  const academicYears = {
    rolloverAcademicYear: jest.fn(async (_s: string, _y: string, dto: { dryRun?: boolean }) => {
      const exists = rows.has(yearKey);
      const plan = {
        dryRun: !!dto.dryRun,
        alreadyExists: exists,
        calendarSystem: 'bikram_sambat',
        sourceYearId: SOURCE,
        targetYear: {
          action: exists ? 'already_exists' : 'create',
          ...(exists || !dto.dryRun ? { yearId: TARGET } : {}),
          name: '2084', startDate: '2027-04-14', endDate: '2028-04-12', startDateBS: '2084/01/01', endDateBS: '2084/12/30',
          status: 'planning', isCurrent: false, calendarType: 'bikram_sambat', rolledOverFromYearId: SOURCE,
        },
        terms: [1, 2].map((seq) => ({
          action: rows.has(termKey(`t${seq}`)) ? 'already_exists' : 'create',
          ...(rows.has(termKey(`t${seq}`)) || !dto.dryRun ? { termId: `t${seq}` } : {}),
          sequence: seq,
        })),
        schoolWeek: { schoolDays: [], action: 'preserved' },
        bellSchedules: [
          { action: 'carry_forward', bellScheduleId: 'bell-open' },
          { action: rows.has(`SCHOOL#${SCHOOL}#BELL#bell-2084`) ? 'already_exists' : 'create', ...(dto.dryRun ? {} : { bellScheduleId: 'bell-2084' }) },
        ],
        summary: { yearCreated: !exists, termsCreated: 0, termsExisting: 0, bellSchedulesCreated: 0, bellSchedulesCarriedForward: 1 },
      };
      if (dto.dryRun) return plan;
      if (yearFails > 0) { yearFails--; throw Object.assign(new Error('network dropped'), { name: 'TimeoutError' }); }
      if (!exists) put({ entityKey: yearKey, entityType: 'ACADEMIC_YEAR', yearId: TARGET, status: 'planning', isCurrent: false, startDate: '2027-04-14', endDate: '2028-04-12' });
      for (const seq of [1, 2]) {
        if (!rows.has(termKey(`t${seq}`))) {
          put({ entityKey: termKey(`t${seq}`), entityType: 'TERM', termId: `t${seq}`, sequence: seq, isActive: true, academicSessionId: rolloverSessionId(TARGET, seq) });
          put({ entityKey: `SCHOOL#${SCHOOL}#ACADSESSION#${rolloverSessionId(TARGET, seq)}`, entityType: 'ACADEMIC_SESSION' });
        }
      }
      if (!rows.has(`SCHOOL#${SCHOOL}#BELL#bell-2084`)) put({ entityKey: `SCHOOL#${SCHOOL}#BELL#bell-2084`, entityType: 'BELLSCHEDULE', bellScheduleId: 'bell-2084' });
      return plan;
    }),
    getAcademicYear: jest.fn(async () => ({ yearId: TARGET, startDate: '2027-04-14', endDate: '2028-04-12' })),
  };

  let blockSeq = 0;
  let blockCost = 0;
  const calendarBlocks = {
    createBlock: jest.fn(async (dto: Row) => {
      now += blockCost;
      const same = [...rows.values()].find((r) => r.entityType === 'CALENDARBLOCK' && r.blockName === dto.blockName && r.startDate === dto.startDate);
      if (same) return { ...same, alreadyExisted: true };
      const blockId = `blk-${++blockSeq}`;
      put({ entityKey: `SCHOOL#${SCHOOL}#BLOCK#${blockId}`, entityType: 'CALENDARBLOCK', blockId, academicYearId: dto.academicYearId, blockName: dto.blockName, startDate: dto.startDate, endDate: dto.endDate, childEventType: dto.childEventType });
      put({ entityKey: `SCHOOL#${SCHOOL}#DATE#${dto.startDate}`, entityType: 'CALENDARDATE', academicYearId: dto.academicYearId, date: dto.startDate, blockId, createdBy: 'u1', updatedBy: 'u1' });
      return { blockId };
    }),
    deleteBlock: jest.fn(async (_s: string, blockId: string) => { rows.delete(`SCHOOL#${SCHOOL}#BLOCK#${blockId}`); return { deletedChildren: 1 }; }),
  };
  const termUsage = {
    termUsage: jest.fn(async () => ({ exams: false, grades: false, verified: true })),
    firstAttendanceDate: jest.fn(async () => undefined as string | undefined),
  };

  const service = new RolloverRunsService(ddb as never, audit as never, academicYears as never, calendarBlocks as never, termUsage as never, clock);
  return {
    rows, service, academicYears, calendarBlocks, termUsage, audit, advance, put,
    failYear: (n = 1) => { yearFails = n; },
    slowBlocks: (ms: number) => { blockCost = ms; },
  };
}

const START = { entryPausedConfirmed: true as const, holidays: { archetype: 'PABSON', region: 'NPL' } };
const ofType = (rows: Map<string, Row>, t: string) => [...rows.values()].filter((r) => r.entityType === t);

beforeEach(() => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { acadYearRollover: 'on' } });
});
afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

describe('rollover runs — flag', () => {
  it('every route is 404 while acadYearRollover is off', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: {} });
    const h = harness();
    await expect(h.service.start(SCHOOL, SOURCE, START, ctx)).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.service.plan(SCHOOL, SOURCE, {}, ctx)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.rows.size).toBe(0);
  });

  it('a tenant key turns it on for that tenant only', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [`acadYearRollover@tenant:${TENANT}`]: 'on' } });
    const h = harness();
    await expect(h.service.list(SCHOOL, SOURCE, ctx)).resolves.toEqual({ items: [] });
    await expect(h.service.list(SCHOOL, SOURCE, { ...ctx, tenantId: 'other' })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('rollover runs — ROLL-2 start and resume', () => {
  it('runs the year and holiday steps, records what it made, and leaves the reported steps pending', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    expect(run.steps.year.status).toBe('done');
    expect(run.steps.holidays.status).toBe('done');
    expect(run.steps.sections.status).toBe('pending');
    expect(run.status).toBe('partial');
    expect(run.targetYearId).toBe(TARGET);
    expect(run.targetBsYear).toBe(2084);
    expect(run.created.yearId).toBe(TARGET);
    expect(run.created.termIds).toEqual(['t1', 't2']);
    expect(run.created.bellScheduleIds).toEqual(['bell-2084']);
    expect(run.created.blockIds.length).toBe(run.steps.holidays.counts?.created);
    expect(run.created.blockIds.length).toBeGreaterThan(0);
    expect(run.leaseUntil).toBeUndefined();
    expect(h.rows.get(RolloverRunKeys.open(SCHOOL, SOURCE))?.runId).toBe(run.runId);
    expect(h.audit.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({ targetEntity: 'ROLLOVER_RUN', action: 'create' }));
  });

  it('refuses a second run of the same year while one is open', async () => {
    const h = harness();
    const first = await h.service.start(SCHOOL, SOURCE, START, ctx);
    const err = await h.service.start(SCHOOL, SOURCE, START, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ errorCode: 'ROLLOVER_RUN_OPEN', details: { runId: first.runId } });
  });

  it('never counts rows that existed before the run as its own', async () => {
    const h = harness();
    h.put({ entityKey: `SCHOOL#${SCHOOL}#YEAR#${TARGET}`, entityType: 'ACADEMIC_YEAR', yearId: TARGET, status: 'planning', isCurrent: false, startDate: '2027-04-14', endDate: '2028-04-12' });
    h.put({ entityKey: `SCHOOL#${SCHOOL}#YEAR#${TARGET}#TERM#t1`, entityType: 'TERM', termId: 't1', sequence: 1, isActive: true });
    const run = await h.service.start(SCHOOL, SOURCE, { entryPausedConfirmed: true }, ctx);
    expect(run.preexisting).toMatchObject({ yearExisted: true, termIds: ['t1'] });
    expect(run.created.yearId).toBeUndefined();
    expect(run.created.termIds).toEqual(['t2']);
    expect(run.steps.holidays).toMatchObject({ status: 'skipped', note: 'NOT_REQUESTED' });
  });

  it('a failed year step is reported as failed, and a resume fills only what is missing', async () => {
    const h = harness();
    h.failYear();
    const failed = await h.service.start(SCHOOL, SOURCE, START, ctx);
    expect(failed.status).toBe('failed');
    expect(failed.steps.year).toMatchObject({ status: 'failed', error: { code: 'TimeoutError' } });
    expect(failed.steps.holidays.status).toBe('pending');

    const resumed = await h.service.resume(SCHOOL, SOURCE, failed.runId, ctx);
    expect(resumed.steps.year.status).toBe('done');
    expect(resumed.steps.holidays.status).toBe('done');
    expect(ofType(h.rows, 'TERM')).toHaveLength(2);
  });

  it('stops before the request time limit and finishes on resume without duplicates', async () => {
    const h = harness();
    h.slowBlocks(STEP_BUDGET_MS / 3);
    const partial = await h.service.start(SCHOOL, SOURCE, START, ctx);
    expect(partial.steps.holidays).toMatchObject({ status: 'pending', note: 'TIME_BUDGET' });
    const madeSoFar = partial.created.blockIds.length;
    expect(madeSoFar).toBeGreaterThan(0);

    h.slowBlocks(0);
    const done = await h.service.resume(SCHOOL, SOURCE, partial.runId, ctx);
    expect(done.steps.holidays.status).toBe('done');
    expect(new Set(done.created.blockIds).size).toBe(done.created.blockIds.length);
    expect(ofType(h.rows, 'CALENDARBLOCK')).toHaveLength(done.created.blockIds.length);
  });

  it('refuses a resume while another request holds the run', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    const key = RolloverRunKeys.run(SCHOOL, SOURCE, run.runId);
    h.rows.set(key, { ...h.rows.get(key), leaseUntil: new Date(Date.parse('2027-04-01T00:00:30Z')).toISOString() });
    await expect(h.service.resume(SCHOOL, SOURCE, run.runId, ctx)).rejects.toMatchObject({ response: { errorCode: 'ROLLOVER_RUN_BUSY' } });
  });
});

describe('rollover runs — step reports', () => {
  it('records a reported step and keeps promotion final once done', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    const fees = await h.service.reportStep(SCHOOL, SOURCE, run.runId, 'fees', { status: 'done', counts: { drafts: 12 }, created: ['f1', 'f2'] }, ctx);
    expect(fees.steps.fees).toMatchObject({ status: 'done', counts: { drafts: 12 }, created: ['f1', 'f2'], updatedBy: 'u1' });

    await h.service.reportStep(SCHOOL, SOURCE, run.runId, 'promotion', { status: 'done' }, ctx);
    await expect(h.service.reportStep(SCHOOL, SOURCE, run.runId, 'promotion', { status: 'failed' }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'ROLLOVER_STEP_FINAL' } });
    await expect(h.service.reportStep(SCHOOL, SOURCE, run.runId, 'promotion', { status: 'undone' }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'ROLLOVER_STEP_NOT_UNDOABLE' } });
  });

  it('refuses a report before the new year exists', async () => {
    const h = harness();
    h.failYear();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    await expect(h.service.reportStep(SCHOOL, SOURCE, run.runId, 'sections', { status: 'done' }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'ROLLOVER_YEAR_NOT_READY' } });
  });

  it('is done once every step is done or skipped', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    for (const step of ['sections', 'fees', 'promotion'] as const) await h.service.reportStep(SCHOOL, SOURCE, run.runId, step, { status: 'done' }, ctx);
    const last = await h.service.reportStep(SCHOOL, SOURCE, run.runId, 'dues', { status: 'skipped', note: 'proposals only' }, ctx);
    expect(last.status).toBe('done');
  });
});

describe('rollover runs — ROLL-4 undo', () => {
  it('removes exactly what the run made, frees the year for a new run, and audits each removal', async () => {
    const h = harness();
    h.put({ entityKey: `SCHOOL#${SCHOOL}#BELL#bell-open`, entityType: 'BELLSCHEDULE', bellScheduleId: 'bell-open' });
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    const undone = await h.service.undo(SCHOOL, SOURCE, run.runId, ctx);

    expect(undone.status).toBe('undone');
    expect(undone.steps.year.status).toBe('undone');
    expect(ofType(h.rows, 'ACADEMIC_YEAR')).toHaveLength(0);
    expect(ofType(h.rows, 'TERM')).toHaveLength(0);
    expect(ofType(h.rows, 'ACADEMIC_SESSION')).toHaveLength(0);
    expect(ofType(h.rows, 'CALENDARBLOCK')).toHaveLength(0);
    expect(ofType(h.rows, 'CALENDARDATE')).toHaveLength(0);
    expect(ofType(h.rows, 'BELLSCHEDULE').map((b) => b.bellScheduleId)).toEqual(['bell-open']);
    expect(h.rows.has(RolloverRunKeys.open(SCHOOL, SOURCE))).toBe(false);
    expect(h.audit.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({ targetEntity: 'ACADEMIC_YEAR', action: 'delete' }));

    const again = await h.service.start(SCHOOL, SOURCE, START, ctx);
    expect(again.created.termIds).toEqual(['t1', 't2']);
  });

  it('keeps a year that existed before the run and removes only the run\'s own terms', async () => {
    const h = harness();
    h.put({ entityKey: `SCHOOL#${SCHOOL}#YEAR#${TARGET}`, entityType: 'ACADEMIC_YEAR', yearId: TARGET, status: 'planning', isCurrent: false, startDate: '2027-04-14', endDate: '2028-04-12' });
    h.put({ entityKey: `SCHOOL#${SCHOOL}#YEAR#${TARGET}#TERM#t1`, entityType: 'TERM', termId: 't1', sequence: 1, isActive: true });
    const run = await h.service.start(SCHOOL, SOURCE, { entryPausedConfirmed: true }, ctx);
    await h.service.undo(SCHOOL, SOURCE, run.runId, ctx);
    expect(ofType(h.rows, 'ACADEMIC_YEAR')).toHaveLength(1);
    expect(ofType(h.rows, 'TERM').map((t) => t.termId)).toEqual(['t1']);
  });

  it('refuses once promotion ran, sections are not undone, or a new term was edited, and lists every reason', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    await h.service.reportStep(SCHOOL, SOURCE, run.runId, 'promotion', { status: 'done' }, ctx);
    await h.service.reportStep(SCHOOL, SOURCE, run.runId, 'sections', { status: 'done' }, ctx);
    const t1 = `SCHOOL#${SCHOOL}#YEAR#${TARGET}#TERM#t1`;
    h.rows.set(t1, { ...h.rows.get(t1), version: 2 });
    const before = h.rows.size;

    const err = await h.service.undo(SCHOOL, SOURCE, run.runId, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ errorCode: 'ROLLOVER_UNDO_REFUSED' });
    const codes = err.getResponse().details.refusals.map((r: { code: string }) => r.code);
    expect(codes).toEqual(expect.arrayContaining(['PROMOTION_RAN', 'STEP_NOT_UNDONE', 'TERM_EDITED']));
    expect(h.rows.size).toBe(before);
    const stored = h.rows.get(RolloverRunKeys.run(SCHOOL, SOURCE, run.runId))!;
    expect(stored.leaseUntil).toBeUndefined();
  });

  it('refuses when the new year has attendance, marks, a holiday the school added, or edited days', async () => {
    const h = harness({ clockStart: Date.parse('2027-04-16T00:00:00Z') });
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    h.termUsage.firstAttendanceDate.mockResolvedValueOnce('2027-04-15');
    h.termUsage.termUsage.mockResolvedValueOnce({ exams: true, grades: false, verified: true });
    h.put({ entityKey: `SCHOOL#${SCHOOL}#BLOCK#mine`, entityType: 'CALENDARBLOCK', blockId: 'mine', academicYearId: TARGET });
    h.put({ entityKey: `SCHOOL#${SCHOOL}#DATE#2027-05-01`, entityType: 'CALENDARDATE', academicYearId: TARGET, date: '2027-05-01', createdBy: 'SYSTEM', updatedBy: 'u9' });
    const err = await h.service.undo(SCHOOL, SOURCE, run.runId, ctx).catch((e) => e);
    const codes = err.getResponse().details.refusals.map((r: { code: string }) => r.code);
    expect(codes).toEqual(expect.arrayContaining(['ATTENDANCE_RECORDED', 'TERM_HAS_MARKS', 'HOLIDAY_ADDED', 'CALENDAR_EDITED']));
    expect(h.termUsage.firstAttendanceDate).toHaveBeenCalledWith(TENANT, SCHOOL, ['2027-04-14', '2027-04-15', '2027-04-16', '2027-04-17']);
  });

  it('does not look for attendance before the new year starts', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    await h.service.undo(SCHOOL, SOURCE, run.runId, ctx);
    expect(h.termUsage.firstAttendanceDate).not.toHaveBeenCalled();
  });

  it('allows the undo after sections and fees are reported undone', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    await h.service.reportStep(SCHOOL, SOURCE, run.runId, 'fees', { status: 'done', created: ['f1'] }, ctx);
    await h.service.reportStep(SCHOOL, SOURCE, run.runId, 'fees', { status: 'undone' }, ctx);
    await expect(h.service.undo(SCHOOL, SOURCE, run.runId, ctx)).resolves.toMatchObject({ status: 'undone' });
  });

  it('closes after the undo window', async () => {
    const h = harness();
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    h.advance(UNDO_WINDOW_MS + 1);
    await expect(h.service.undo(SCHOOL, SOURCE, run.runId, ctx)).rejects.toMatchObject({ response: { errorCode: 'ROLLOVER_UNDO_WINDOW_CLOSED' } });
  });

  it('stops without removing anything else when a row changes mid-undo', async () => {
    const h = harness({ clockStart: Date.parse('2027-04-16T00:00:00Z') });
    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    const yearKey = `SCHOOL#${SCHOOL}#YEAR#${TARGET}`;
    const realGet = h.termUsage.firstAttendanceDate;
    realGet.mockImplementationOnce(async () => {
      h.rows.set(yearKey, { ...h.rows.get(yearKey), version: 2 });
      return undefined;
    });
    await expect(h.service.undo(SCHOOL, SOURCE, run.runId, ctx)).rejects.toMatchObject({ response: { errorCode: 'ROLLOVER_UNDO_ROW_CHANGED' } });
    expect(h.rows.has(yearKey)).toBe(true);
    expect(h.rows.get(RolloverRunKeys.run(SCHOOL, SOURCE, run.runId))!.status).not.toBe('undone');
  });
});

describe('rollover runs — ROLL-1 plan', () => {
  it('returns the year dry run, the seed holidays to add, the open run and every step with its owner', async () => {
    const h = harness();
    const plan = await h.service.plan(SCHOOL, SOURCE, { archetype: 'PABSON', region: 'NPL' }, ctx);
    expect(plan.year.dryRun).toBe(true);
    expect(plan.holidays).toMatchObject({ requested: true, seedFound: true, alreadyInYear: 0 });
    expect(plan.holidays.toCreate).toBe(plan.holidays.inYear);
    expect(plan.openRun).toBeNull();
    expect(plan.steps.find((s) => s.step === 'promotion')).toMatchObject({ owner: 'academics', undoable: false, runBy: 'client' });
    expect(h.rows.size).toBe(0);

    const run = await h.service.start(SCHOOL, SOURCE, START, ctx);
    const after = await h.service.plan(SCHOOL, SOURCE, { archetype: 'PABSON', region: 'NPL' }, ctx);
    expect(after.openRun).toEqual({ runId: run.runId, status: 'partial' });
    expect(after.holidays.toCreate).toBe(0);
  });

  it('says when no seed covers the year', async () => {
    const h = harness();
    const plan = await h.service.plan(SCHOOL, SOURCE, { archetype: 'GENERIC', region: 'USA' }, ctx);
    expect(plan.holidays).toMatchObject({ requested: true, seedFound: false, appliedFallback: 'none' });
  });
});

describe('rollover run helpers', () => {
  it('derives the overall status from the steps', () => {
    const steps = initialSteps(true);
    expect(deriveRunStatus(steps, false)).toBe('partial');
    steps.year.status = 'failed';
    expect(deriveRunStatus(steps, false)).toBe('failed');
    expect(deriveRunStatus(steps, true)).toBe('undone');
  });

  it('keeps only the seed holidays inside the year', () => {
    const seed = {
      singleDay: [{ date: '2027-05-01', name: 'A', category: 'national' }, { date: '2029-01-01', name: 'Out', category: 'national' }],
      blocks: [{ startDate: '2027-10-08', endDate: '2027-10-16', name: 'Dashain', category: 'religious' }],
    } as never;
    expect(seedHolidayBodies(seed, '2027-04-14', '2028-04-12').map((b) => [b.name, b.descriptor, b.eventType])).toEqual([
      ['A', 'national_observance', 'holiday'],
      ['Dashain', 'religious_festival', 'break'],
    ]);
  });
});
