import { AttendanceDayWriter, MAX_ATTEMPTS, type DayWriteRequest, type DayWriteRow } from './attendance-day-writer';
import { DayStateKeys } from './day-state';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { sectionEnrollmentKey } from '../common/entities/section-enrollment.entity';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const DATE = '2027-01-05';
const ctx = { tenantId: T, userId: 'teacher-1', jwtToken: 'jwt' } as never;

type Row = Record<string, any>;

/**
 * An in-memory table that enforces the conditions this writer uses, all or
 * nothing per transaction, so races and retries run for real.
 */
function table({ inFlightMs = 0, auditCoverage = true }: { inFlightMs?: number; auditCoverage?: boolean } = {}) {
  const rows = new Map<string, Row>();
  /** Items a transaction holds while it runs: DynamoDB cancels another transaction that touches one (TransactionConflict). */
  const inFlight = new Set<string>();
  let conflicts = 0;
  const conflict = (i: number, n: number) => Object.assign(new Error('Transaction cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: Array.from({ length: n }, (_, k) => ({ Code: k === i ? 'TransactionConflict' : 'None' })),
  });
  const keyOf = (it: Row) => (it.Put ? it.Put.Item.entityKey : (it.Update ?? it.Delete ?? it.ConditionCheck).Key.entityKey);
  const failed = (i: number, n: number) => Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: Array.from({ length: n }, (_, k) => ({ Code: k === i ? 'ConditionalCheckFailed' : 'None' })),
  });
  const holds = (row: Row | undefined, cond: string | undefined, values: Row = {}): boolean => {
    if (!cond) return true;
    if (cond === 'attribute_not_exists(entityKey)') return !row;
    if (/^#?version = :d?v$/.test(cond)) return !!row && row.version === (values[':v'] ?? values[':dv']);
    if (cond === 'attribute_exists(entityKey) AND (attribute_not_exists(#version) OR #version = :v)') return !!row && (row.version === undefined || row.version === values[':v']);
    if (cond === 'updatedAt = :seen') return !!row && row.updatedAt === values[':seen'];
    if (cond.startsWith('attribute_exists(entityKey) AND attribute_not_exists(updatedAt)')) return !!row && !row.updatedAt;
    if (cond.startsWith('attribute_exists(entityKey) AND (attribute_not_exists(isActive)')) return !!row && row.isActive !== false && row.status !== 'closed';
    throw new Error(`unhandled condition ${cond}`);
  };
  /** Runs before a transaction is checked: lets a test land a competing write in the gap. */
  let beforeCommit: (() => void) | undefined;
  const writes: Row[][] = [];
  const ddb = {
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (rows.has(key) ? structuredClone(rows.get(key)) : null)),
    queryGSI: jest.fn(async (_c: unknown, _i: string, pk: string, prefix: string) => ({
      items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix) && pk.endsWith(`#STUDENT#${r.studentId}`)).map((r) => structuredClone(r)),
    })),
    transactWrite: jest.fn(async (_c: unknown, items: Row[]) => {
      const hook = beforeCommit;
      beforeCommit = undefined;
      hook?.();
      if (inFlightMs > 0) {
        const keys = items.map(keyOf);
        const busy = keys.findIndex((k) => inFlight.has(k));
        if (busy >= 0) {
          conflicts++;
          throw conflict(busy, items.length);
        }
        keys.forEach((k) => inFlight.add(k));
        await new Promise((r) => setTimeout(r, inFlightMs));
        keys.forEach((k) => inFlight.delete(k));
      }
      items.forEach((it, i) => {
        const op = it.Put ?? it.Update ?? it.Delete ?? it.ConditionCheck;
        const key = it.Put ? it.Put.Item.entityKey : op.Key.entityKey;
        if (!holds(rows.get(key), op.ConditionExpression, op.ExpressionAttributeValues)) throw failed(i, items.length);
      });
      writes.push(items);
      for (const it of items) {
        if (it.Put) rows.set(it.Put.Item.entityKey, structuredClone(it.Put.Item));
        if (it.Delete) rows.delete(it.Delete.Key.entityKey);
        if (it.Update) {
          const v = it.Update.ExpressionAttributeValues;
          const row = rows.get(it.Update.Key.entityKey)!;
          const next: Row = { ...row, status: v[':status'], note: v[':note'], reason: v[':reason'], version: v[':next'] };
          if (':aer' in v) next.attendanceEventReason = v[':aer'];
          if (':excused' in v) next.excused = v[':excused'];
          if (/REMOVE.*excused/.test(it.Update.UpdateExpression)) delete next.excused;
          rows.set(it.Update.Key.entityKey, next);
        }
      }
    }),
  };
  const events: Row[] = [];
  const audit = {
    transact: jest.fn(async (c: unknown, _ctx: unknown, items: Row[], ev: Row[]) => {
      await ddb.transactWrite(c, items);
      if (auditCoverage) events.push(...ev);
    }),
    commit: jest.fn(async (c: unknown, _ctx: unknown, items: Row[], ev: Row[]) => {
      await ddb.transactWrite(c, items);
      events.push(...ev);
    }),
  };
  let tick = 0;
  const writer = new AttendanceDayWriter(ddb as never, audit as never, () => `2027-01-05T08:00:${String(tick++).padStart(2, '0')}Z`);
  return {
    rows, writes, events, audit, writer, ddb, conflicts: () => conflicts,
    land: (fn: () => void) => { beforeCommit = fn; },
    section: (id: string, extra: Row = {}) => rows.set(EntityKeyBuilder.section(SCHOOL, id), { entityKey: EntityKeyBuilder.section(SCHOOL, id), sectionId: id, courseName: 'Math', ...extra }),
    enroll: (sectionId: string, studentId: string, extra: Row = {}) => {
      const key = sectionEnrollmentKey(SCHOOL, sectionId, studentId);
      rows.set(key, { entityKey: key, studentId, sectionId, isActive: true, beginDate: '2026-04-14', updatedAt: '2026-04-14T00:00:00Z', ...extra });
    },
    mark: (sectionId: string, studentId: string) => rows.get(EntityKeyBuilder.sectionAttendance(DATE, sectionId, studentId)),
    day: (studentId: string) => rows.get(DayStateKeys.entityKey(DATE, studentId)),
  };
}

const req = (sectionId: string, mutationId: string, rows: DayWriteRow[]): DayWriteRequest =>
  ({ schoolId: SCHOOL, sectionId, date: DATE, academicYearId: 'year-1', policy: 'daily_presence', mutationId, rows });
const set = (studentId: string, status: string, expectedVersion?: number, extra: Partial<DayWriteRow> = {}): DayWriteRow =>
  ({ studentId, op: 'set', status, ...(expectedVersion !== undefined && { expectedVersion }), ...extra });

function school() {
  const db = table();
  for (const s of ['sec-a', 'sec-b']) {
    db.section(s);
    for (const st of ['stu-1', 'stu-2']) db.enroll(s, st);
  }
  return db;
}

describe('AttendanceDayWriter — create, update and clear (ATT-S1.02)', () => {
  it('a first mark creates the row at version 1 and the day-state in one transaction, with its audit row', async () => {
    const db = school();
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    expect(out).toEqual({ studentId: 'stu-1', result: 'created', version: 1, ownerSectionId: 'sec-a' });
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'present', version: 1, academicYearId: 'year-1' });
    expect(db.day('stu-1')).toMatchObject({ ownerSectionId: 'sec-a', version: 1, schoolDay: { status: 'present' } });
    expect(db.writes).toHaveLength(1);
    expect(db.events).toEqual([expect.objectContaining({ action: 'SECTION_ATTENDANCE_RECORDED', mutationId: 'm1#stu-1' })]);
  });

  it('an update needs the version the client loaded; a stale one gets the current version and changes nothing', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    const [ok] = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [set('stu-1', 'late', 1)]));
    expect(ok).toMatchObject({ result: 'updated', version: 2 });
    const [stale] = await db.writer.write({} as never, ctx, req('sec-a', 'm3', [set('stu-1', 'absent', 1)]));
    expect(stale).toEqual({ studentId: 'stu-1', result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion: 2 });
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'late', version: 2 });
    const [blind] = await db.writer.write({} as never, ctx, req('sec-a', 'm4', [set('stu-1', 'absent')]));
    expect(blind).toMatchObject({ result: 'conflict', currentVersion: 2 });
  });

  it('an unchanged mark is a no-op that keeps the version; a clear with the loaded version deletes the row and frees the day', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    const [same] = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [set('stu-1', 'present', 1)]));
    expect(same).toMatchObject({ result: 'unchanged', version: 1 });
    expect(db.day('stu-1')!.version).toBe(1);
    const [stale] = await db.writer.write({} as never, ctx, req('sec-a', 'm3', [{ studentId: 'stu-1', op: 'clear', expectedVersion: 0 }]));
    expect(stale).toMatchObject({ result: 'conflict', currentVersion: 1 });
    const [cleared] = await db.writer.write({} as never, ctx, req('sec-a', 'm4', [{ studentId: 'stu-1', op: 'clear', expectedVersion: 1 }]));
    expect(cleared).toMatchObject({ result: 'cleared', version: 0 });
    expect(db.mark('sec-a', 'stu-1')).toBeUndefined();
    expect(db.day('stu-1')).toMatchObject({ sections: {}, version: 2 });
    expect(db.events.at(-1)).toMatchObject({ action: 'SECTION_ATTENDANCE_CLEARED', before: expect.objectContaining({ status: 'present' }) });
  });

  it('clear commits SECTION_ATTENDANCE_CLEARED unconditionally via audit.commit even when acadAuditCoverage is off', async () => {
    const db = table({ auditCoverage: false });
    db.section('sec-a');
    db.enroll('sec-a', 'stu-1');
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    expect(db.audit.transact).toHaveBeenCalledTimes(1);
    expect(db.events).toHaveLength(0);

    const [cleared] = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [{ studentId: 'stu-1', op: 'clear', expectedVersion: 1 }]));
    expect(cleared).toMatchObject({ result: 'cleared', version: 0 });
    expect(db.audit.commit).toHaveBeenCalledTimes(1);
    expect(db.events).toHaveLength(1);
    expect(db.events[0]).toMatchObject({ action: 'SECTION_ATTENDANCE_CLEARED', before: expect.objectContaining({ status: 'present' }) });
  });

  it('a legacy mark saved without a version is edited and cleared as version 0, not retried into contention', async () => {
    const db = school();
    const legacy = (studentId: string) => {
      const key = EntityKeyBuilder.sectionAttendance(DATE, 'sec-a', studentId);
      db.rows.set(key, { entityKey: key, studentId, sectionId: 'sec-a', status: 'absent' });
    };
    legacy('stu-1');
    legacy('stu-2');
    const [edited] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present', 0)]));
    expect(edited).toMatchObject({ result: 'updated', version: 1 });
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'present', version: 1 });
    const [cleared] = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [{ studentId: 'stu-2', op: 'clear' }]));
    expect(cleared).toMatchObject({ result: 'cleared' });
    expect(db.mark('sec-a', 'stu-2')).toBeUndefined();
    expect(db.ddb.transactWrite).toHaveBeenCalledTimes(2);
  });

  it('bulk: each row keeps its own version and outcome', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    const out = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [set('stu-1', 'absent', 0), set('stu-2', 'present')]));
    expect(out.map((o) => o.result)).toEqual(['conflict', 'created']);
  });
});

describe('AttendanceDayWriter — recorded context (#1722)', () => {
  it('looks the context up only when a save creates a mark, and stamps it on the new row', async () => {
    const db = school();
    const lookup = jest.fn(async () => ({ teacherOfRecordId: 'T1', bellScheduleName: 'Morning' }));
    await db.writer.write({} as never, ctx, { ...req('sec-a', 'm1', [set('stu-1', 'present')]), recordedContext: lookup });
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ recordedContext: { teacherOfRecordId: 'T1', bellScheduleName: 'Morning' } });
    expect(lookup).toHaveBeenCalledTimes(1);

    const again = jest.fn(async () => ({ teacherOfRecordId: 'T2' }));
    await db.writer.write({} as never, ctx, { ...req('sec-a', 'm2', [set('stu-1', 'late', 1)]), recordedContext: again });
    expect(again).not.toHaveBeenCalled();
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'late', recordedContext: { teacherOfRecordId: 'T1' } });
  });
});

describe('AttendanceDayWriter — a past mark keeps its original teacher (#1736)', () => {
  it('a correction by someone else after the teacher left changes the status only; who recorded it and the teacher of record stay', async () => {
    const db = school();
    const lookup = async () => ({ teacherOfRecordId: 'T-ORIGINAL', teacherOfRecordName: 'Original Teacher' });
    await db.writer.write({} as never, ctx, { ...req('sec-a', 'm1', [set('stu-1', 'present')]), recordedContext: lookup });

    const admin = { tenantId: T, userId: 'admin-1', jwtToken: 'jwt' } as never;
    const swapped = async () => ({ teacherOfRecordId: 'T-REPLACEMENT' });
    await db.writer.write({} as never, admin, { ...req('sec-a', 'm2', [set('stu-1', 'absent', 1)]), recordedContext: swapped });

    const update = db.writes.at(-1)!.map((it: any) => it.Update?.UpdateExpression).find(Boolean) as string;
    expect(update).not.toMatch(/recordedBy|recordedContext|createdBy/);
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({
      status: 'absent',
      recordedBy: 'teacher-1',
      createdBy: 'teacher-1',
      recordedContext: { teacherOfRecordId: 'T-ORIGINAL', teacherOfRecordName: 'Original Teacher' },
    });
  });
});

describe('AttendanceDayWriter — one owner per day', () => {
  it('a later class records its own Present or Absent; the day stays with the first attending class', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    const [absent] = await db.writer.write({} as never, ctx, req('sec-b', 'm2', [set('stu-1', 'absent')]));
    expect(absent).toMatchObject({ result: 'created', ownerSectionId: 'sec-a' });
    expect(db.mark('sec-b', 'stu-1')).toMatchObject({ status: 'absent' });
    expect(db.day('stu-1')).toMatchObject({ ownerSectionId: 'sec-a', schoolDay: { status: 'present' } });
  });

  it('concurrent first writes: the loser re-reads, keeps the winner as owner and adds its own mark', async () => {
    const db = school();
    // sec-b's first Present commits after sec-a read the empty day and before sec-a commits.
    db.land(() => {
      db.rows.set(EntityKeyBuilder.sectionAttendance(DATE, 'sec-b', 'stu-1'), { entityKey: EntityKeyBuilder.sectionAttendance(DATE, 'sec-b', 'stu-1'), status: 'present', version: 1 });
      db.rows.set(DayStateKeys.entityKey(DATE, 'stu-1'), {
        entityKey: DayStateKeys.entityKey(DATE, 'stu-1'), schoolId: SCHOOL, studentId: 'stu-1', date: DATE, policy: 'daily_presence',
        sections: { 'sec-b': { status: 'present', attendingSince: '2027-01-05T07:59:59Z', version: 1 } }, ownerSectionId: 'sec-b', version: 1,
      });
    });
    const [a] = await db.writer.write({} as never, ctx, req('sec-a', 'ma', [set('stu-1', 'present')]));
    expect(a).toMatchObject({ result: 'created', ownerSectionId: 'sec-b' });
    expect(db.day('stu-1')).toMatchObject({ ownerSectionId: 'sec-b', version: 2, sections: { 'sec-a': { status: 'present' }, 'sec-b': { status: 'present' } } });
    expect(db.ddb.transactWrite).toHaveBeenCalledTimes(2);
  });

  it('a Late from another section landing mid-save is retried, not lost', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    db.land(() => {
      const day = db.day('stu-1')!;
      db.rows.set(DayStateKeys.entityKey(DATE, 'stu-1'), { ...day, sections: { ...day.sections, 'sec-b': { status: 'late', version: 1 } }, version: day.version + 1 });
    });
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [set('stu-1', 'remote', 1)]));
    expect(out).toMatchObject({ result: 'updated', version: 2 });
    expect(db.day('stu-1')!.sections).toMatchObject({ 'sec-a': { status: 'remote' }, 'sec-b': { status: 'late' } });
  });

  it(`gives up with 409 ATTENDANCE_CONTENDED after ${MAX_ATTEMPTS} lost races`, async () => {
    const db = school();
    const bump = () => {
      const key = DayStateKeys.entityKey(DATE, 'stu-1');
      const day = db.rows.get(key) ?? { entityKey: key, sections: {}, policy: 'daily_presence', version: 0 };
      db.rows.set(key, { ...day, version: day.version + 1 });
      db.land(bump);
    };
    db.land(bump);
    await expect(db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'excused')])))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_CONTENDED' } });
    expect(db.mark('sec-a', 'stu-1')).toBeUndefined();
  });
});

describe('AttendanceDayWriter — retries of the same save', () => {
  it('the same mutationId and payload replays the first outcome with no new writes or audit rows', async () => {
    const db = school();
    const first = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    await db.writer.write({} as never, ctx, req('sec-a', 'm2', [set('stu-1', 'late', 1)]));
    const writes = db.writes.length;
    const again = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    expect(again).toEqual([{ ...first[0], replayed: true }]);
    expect(db.writes).toHaveLength(writes);
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'late', version: 2 });
  });

  it('the same mutationId with another payload is IDEMPOTENCY_CONFLICT', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'absent')]));
    expect(out).toEqual({ studentId: 'stu-1', result: 'refused', code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('a refusal is the save\'s outcome: its retry replays the refusal', async () => {
    const db = school();
    db.section('sec-a', { status: 'closed' });
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    db.section('sec-a');
    const [again] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    expect(again).toMatchObject({ result: 'refused', code: 'SECTION_CLOSED', replayed: true });
  });
});

describe('AttendanceDayWriter — the classroom and roster decide, with no side effects on refusal', () => {
  it.each([
    ['a closed classroom', (db: ReturnType<typeof table>) => db.section('sec-a', { status: 'closed' }), 'SECTION_CLOSED'],
    ['a deleted classroom', (db: ReturnType<typeof table>) => db.section('sec-a', { isActive: false }), 'SECTION_DELETED'],
    ['a missing classroom', (db: ReturnType<typeof table>) => db.rows.delete(EntityKeyBuilder.section(SCHOOL, 'sec-a')), 'SECTION_NOT_FOUND'],
    ['a student not on the roster that day', (db: ReturnType<typeof table>) => db.enroll('sec-a', 'stu-1', { isActive: false, endDate: '2027-01-01' }), 'ATTENDANCE_STUDENT_NOT_ON_ROSTER'],
  ])('%s refuses with no mark, day-state or audit row', async (_label, arrange, code) => {
    const db = school();
    arrange(db);
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    expect(out).toMatchObject({ result: 'refused', code });
    expect(db.mark('sec-a', 'stu-1')).toBeUndefined();
    expect(db.day('stu-1')).toBeUndefined();
    expect(db.events).toEqual([]);
  });

  it('a drop or a close landing between the read and the commit aborts the save, and the re-read refuses it', async () => {
    const db = school();
    db.land(() => db.enroll('sec-a', 'stu-1', { isActive: false, endDate: '2027-01-01', updatedAt: '2027-01-05T07:59:00Z' }));
    const [dropped] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'present')]));
    expect(dropped).toMatchObject({ result: 'refused', code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' });
    db.land(() => db.section('sec-a', { status: 'closed' }));
    const [closed] = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [set('stu-2', 'present')]));
    expect(closed).toMatchObject({ result: 'refused', code: 'SECTION_CLOSED' });
    expect(db.mark('sec-a', 'stu-1')).toBeUndefined();
    expect(db.mark('sec-a', 'stu-2')).toBeUndefined();
  });

  it('an unresolved attendance policy is refused, never counted under another policy', async () => {
    const db = school();
    await expect(db.writer.write({} as never, ctx, { ...req('sec-a', 'm1', [set('stu-1', 'present')]), policy: undefined as never }))
      .rejects.toMatchObject({ code: 'ATTENDANCE_POLICY_UNAVAILABLE' });
  });
});

describe('AttendanceDayWriter — days saved before the cutover (ATT-S1.03)', () => {
  const legacy = (db: ReturnType<typeof table>, sectionId: string, studentId: string, status: string, extra: Row = {}) => {
    const key = EntityKeyBuilder.sectionAttendance(DATE, sectionId, studentId);
    db.rows.set(key, { entityKey: key, schoolId: SCHOOL, sectionId, studentId, date: DATE, status, createdAt: '2027-01-05T07:00:00Z', ...extra });
  };

  it('a day with marks but no day-state is seeded from them, so the earlier attending section still owns it', async () => {
    const db = school();
    legacy(db, 'sec-a', 'stu-1', 'present', { version: 1 });
    const [late] = await db.writer.write({} as never, ctx, req('sec-b', 'm2', [set('stu-1', 'late')]));
    expect(late).toMatchObject({ result: 'created', ownerSectionId: 'sec-a' });
    expect(db.day('stu-1')).toMatchObject({ ownerSectionId: 'sec-a', version: 1, sections: { 'sec-a': { status: 'present', version: 1 }, 'sec-b': { status: 'late', version: 1 } } });
  });

  it('a client that sends no version edits the current mark (last write wins), and its retry still replays', async () => {
    const db = school();
    legacy(db, 'sec-a', 'stu-1', 'present', { version: 3 });
    const row = set('stu-1', 'absent', undefined, { expectedVersion: 'any' });
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [row]));
    expect(out).toMatchObject({ result: 'updated', version: 4 });
    const [again] = await db.writer.write({} as never, ctx, req('sec-a', 'm1', [row]));
    expect(again).toMatchObject({ result: 'updated', version: 4, replayed: true });
  });
});

describe('AttendanceDayWriter — a full class at once', () => {
  it('plans rows a few at a time, commits them one at a time (#1806) and returns outcomes in request order', async () => {
    const db = table();
    db.section('sec-a');
    const ids = Array.from({ length: 30 }, (_, i) => `stu-${String(i).padStart(2, '0')}`);
    ids.forEach((id) => db.enroll('sec-a', id));
    let inFlight = 0;
    let peak = 0;
    let reading = 0;
    let peakReads = 0;
    const read = db.ddb.getItem.getMockImplementation()!;
    db.ddb.getItem.mockImplementation(async (...args: any[]) => {
      peakReads = Math.max(peakReads, ++reading);
      await new Promise((r) => setTimeout(r, 1));
      try { return await (read as any)(...args); } finally { reading--; }
    });
    const inner = db.ddb.transactWrite.getMockImplementation()!;
    db.ddb.transactWrite.mockImplementation(async (...args: any[]) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 1));
      try { return await (inner as any)(...args); } finally { inFlight--; }
    });
    const out = await db.writer.write({} as never, ctx, req('sec-a', 'm1', ids.map((id) => set(id, 'present'))));
    expect(out.map((o) => o.studentId)).toEqual(ids);
    expect(out.every((o) => o.result === 'created')).toBe(true);
    expect(peak).toBe(1);
    expect(peakReads).toBeGreaterThan(5);
  });
});

describe('AttendanceDayWriter — a whole class in one save (#1806)', () => {
  const klass = (db: ReturnType<typeof table>, n: number) => {
    db.section('sec-a');
    const ids = Array.from({ length: n }, (_, i) => `stu-${String(i + 1).padStart(2, '0')}`);
    for (const id of ids) db.enroll('sec-a', id);
    return ids;
  };

  it('saves all 45 rows when the table cancels overlapping transactions, as DynamoDB does', async () => {
    const db = table({ inFlightMs: 2 });
    const ids = klass(db, 45);
    const statuses = ['present', 'absent', 'late'];
    const out = await db.writer.write({} as never, ctx, req('sec-a', 'm1', ids.map((id, i) => set(id, statuses[i % 3], 0))));
    expect(out.filter((o) => o.result !== 'created')).toEqual([]);
    expect(out.map((o) => o.studentId)).toEqual(ids);
    for (const [i, id] of ids.entries()) {
      expect(db.mark('sec-a', id)).toMatchObject({ status: statuses[i % 3], version: 1 });
      expect(db.day(id)).toMatchObject({ sections: { 'sec-a': { status: statuses[i % 3] } }, version: 1 });
    }
    expect(db.writes).toHaveLength(45);
    expect(db.conflicts()).toBe(0);
  });

  it('a conflict with another request in flight is retried, not reported as failed', async () => {
    const db = table();
    const ids = klass(db, 3);
    const lost = Object.assign(new Error('Transaction cancelled'), {
      name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'TransactionConflict' }],
    });
    db.ddb.transactWrite.mockRejectedValueOnce(lost).mockRejectedValueOnce(Object.assign(new Error('slow down'), { name: 'ThrottlingException' }));
    const out = await db.writer.write({} as never, ctx, req('sec-a', 'm1', ids.map((id) => set(id, 'present', 0))));
    expect(out.map((o) => o.result)).toEqual(['created', 'created', 'created']);
    expect(db.ddb.transactWrite).toHaveBeenCalledTimes(5);
  });

  it('a row that keeps losing is an explicit ATTENDANCE_CONTENDED failure, and the same mutationId saves it later without touching the saved rows', async () => {
    const db = table();
    const ids = klass(db, 3);
    const real = db.ddb.transactWrite.getMockImplementation()!;
    db.ddb.transactWrite.mockImplementation(async (c: unknown, items: Row[]) => {
      if (items.some((it) => it.Put?.Item?.entityKey === EntityKeyBuilder.sectionAttendance(DATE, 'sec-a', 'stu-02'))) {
        throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'TransactionConflict' }] });
      }
      return real(c, items);
    });
    const rows = ids.map((id) => set(id, 'absent', 0));
    const first = await db.writer.write({} as never, ctx, req('sec-a', 'm1', rows));
    expect(first).toEqual([
      expect.objectContaining({ studentId: 'stu-01', result: 'created' }),
      { studentId: 'stu-02', result: 'failed', code: 'ATTENDANCE_CONTENDED' },
      expect.objectContaining({ studentId: 'stu-03', result: 'created' }),
    ]);
    expect(db.mark('sec-a', 'stu-02')).toBeUndefined();

    db.ddb.transactWrite.mockImplementation(real);
    const writes = db.writes.length;
    const retry = await db.writer.write({} as never, ctx, req('sec-a', 'm1', rows));
    expect(retry).toEqual([
      expect.objectContaining({ studentId: 'stu-01', result: 'created', replayed: true }),
      expect.objectContaining({ studentId: 'stu-02', result: 'created' }),
      expect.objectContaining({ studentId: 'stu-03', result: 'created', replayed: true }),
    ]);
    expect(retry[1]).not.toHaveProperty('replayed');
    expect(db.writes).toHaveLength(writes + 1);
    expect(db.mark('sec-a', 'stu-02')).toMatchObject({ status: 'absent', version: 1 });
  });
});

describe('AttendanceDayWriter — scan station marks (#1934)', () => {
  const scan = (studentId: string) => set(studentId, 'present', undefined, { expectedVersion: 'any', checkInTime: '07:42', source: 'scan' });

  it('a scan creates the mark with its source and check-in time, and the audit row says it was a scan', async () => {
    const db = school();
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'scan-1#sec-a', [scan('stu-1')]));
    expect(out).toMatchObject({ result: 'created', version: 1 });
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'present', checkInTime: '07:42', source: 'scan' });
    expect(db.events[0]).toMatchObject({ action: 'SECTION_ATTENDANCE_RECORDED', after: { status: 'present', source: 'scan' } });
  });

  it("a scan never changes a mark already there: a teacher's absent stays absent", async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'teacher-1', [set('stu-1', 'absent')]));
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'scan-1#sec-a', [scan('stu-1')]));
    expect(out).toMatchObject({ result: 'unchanged', version: 1 });
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'absent' });
    expect(db.mark('sec-a', 'stu-1')!.source).toBeUndefined();
  });

  it("a second scan keeps the first scan's time", async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'scan-1#sec-a', [scan('stu-1')]));
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'scan-2#sec-a', [{ ...scan('stu-1'), checkInTime: '09:10' }]));
    expect(out.result).toBe('unchanged');
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ checkInTime: '07:42' });
  });

  it("a teacher's correction of a scanned mark removes the scan source", async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'scan-1#sec-a', [scan('stu-1')]));
    const [out] = await db.writer.write({} as never, ctx, req('sec-a', 'teacher-1', [set('stu-1', 'tardy', 1)]));
    expect(out).toMatchObject({ result: 'updated', version: 2 });
    const update = db.writes[1].find((it) => it.Update)!.Update;
    expect(update.UpdateExpression).toMatch(/ REMOVE #source$/);
    expect(update.ExpressionAttributeNames).toMatchObject({ '#source': 'source' });
    expect(db.events[1]).toMatchObject({ before: { source: 'scan' }, after: { status: 'tardy' } });
    expect(db.events[1].after.source).toBeUndefined();
  });

  it("a correction of a person's mark has no REMOVE clause, as before", async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'teacher-1', [set('stu-1', 'present')]));
    await db.writer.write({} as never, ctx, req('sec-a', 'teacher-2', [set('stu-1', 'absent', 1)]));
    const update = db.writes[1].find((it) => it.Update)!.Update;
    expect(update.UpdateExpression).not.toMatch(/REMOVE/);
    expect(update.ExpressionAttributeNames).not.toHaveProperty('#source');
  });

  it('the save hash of a non-scan row is unchanged, so stored mutation records still replay', () => {
    const { payloadHash } = jest.requireActual('./attendance-day-writer');
    const r = req('sec-a', 'm', []);
    expect(payloadHash(r, set('stu-1', 'present'))).toBe(payloadHash(r, { ...set('stu-1', 'present'), source: undefined }));
    expect(payloadHash(r, set('stu-1', 'present'))).not.toBe(payloadHash(r, { ...set('stu-1', 'present'), source: 'scan' }));
    expect(payloadHash(r, set('stu-1', 'present'))).toBe(
      require('crypto').createHash('sha256').update(JSON.stringify([SCHOOL, 'sec-a', DATE, 'stu-1', 'set', 'present', null, null, 0, null])).digest('hex'),
    );
  });
});

describe('AttendanceDayWriter — an excused late (#2554)', () => {
  it('is stored beside the status, stays Tardy, and the day still counts as attended', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'late', undefined, { excused: true, reason: 'bus' })]));
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ status: 'late', excused: true, attendanceEventCategory: 'Tardy', attendanceEventReason: 'bus' });
    expect(db.day('stu-1')).toMatchObject({ schoolDay: { status: 'present', weight: 1 } });
    expect(db.events.at(-1)).toMatchObject({ after: expect.objectContaining({ status: 'late', excused: true }) });
  });

  it('changing only the flag is a change; a save without it keeps it; a status that is not late drops it', async () => {
    const db = school();
    await db.writer.write({} as never, ctx, req('sec-a', 'm1', [set('stu-1', 'late')]));
    expect(db.mark('sec-a', 'stu-1')).not.toHaveProperty('excused');

    const [on] = await db.writer.write({} as never, ctx, req('sec-a', 'm2', [set('stu-1', 'late', 1, { excused: true })]));
    expect(on).toMatchObject({ result: 'updated', version: 2 });
    expect(db.mark('sec-a', 'stu-1')).toMatchObject({ excused: true });

    const [kept] = await db.writer.write({} as never, ctx, req('sec-a', 'm3', [set('stu-1', 'late', 2)]));
    expect(kept).toMatchObject({ result: 'unchanged', version: 2 });

    const [off] = await db.writer.write({} as never, ctx, req('sec-a', 'm4', [set('stu-1', 'late', 2, { excused: false })]));
    expect(off).toMatchObject({ result: 'updated', version: 3 });
    expect(db.mark('sec-a', 'stu-1')).not.toHaveProperty('excused');

    await db.writer.write({} as never, ctx, req('sec-a', 'm5', [set('stu-1', 'late', 3, { excused: true })]));
    await db.writer.write({} as never, ctx, req('sec-a', 'm6', [set('stu-1', 'present', 4)]));
    expect(db.mark('sec-a', 'stu-1')).not.toHaveProperty('excused');
  });
});
