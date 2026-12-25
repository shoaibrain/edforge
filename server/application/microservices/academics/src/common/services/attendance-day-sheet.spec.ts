import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from './dynamodb-client.service';
import { openSchoolDays } from './attendance-day-sheet';
import { QUIET_MS } from './attendance-day-sheet.format';
import { AttendanceService } from '../../attendance/attendance.service';
import type { SchoolAttendance } from '../entities/school-attendance.entity';

const TENANT = 'ten-1';
const SCHOOL = 'sch-1';
const DATE = '2026-09-01';
const row = (studentId: string, extra: Record<string, unknown> = {}) => ({
  tenantId: TENANT, entityKey: `SCH_ATTEND#${DATE}#${studentId}`, entityType: 'SCHOOL_ATTENDANCE',
  schoolId: SCHOOL, date: DATE, studentId, studentName: `Name ${studentId}`, status: 'present', academicYearId: 'ay', ...extra,
});

/** A table in memory that understands the commands the client service and the sheets send. */
function table() {
  const items = new Map<string, any>();
  const of = (command: any) => command.input ?? command.params ?? command;
  const apply = (name: string, input: any) => {
    if (name === 'PutCommand') items.set(input.Item.entityKey, input.Item);
    if (name === 'DeleteCommand') items.delete(input.Key.entityKey);
    if (name === 'UpdateCommand') {
      const v = input.ExpressionAttributeValues;
      const old = items.get(input.Key.entityKey) ?? { ...input.Key };
      if (input.UpdateExpression.startsWith('ADD seq')) {
        items.set(input.Key.entityKey, { ...old, seq: (old.seq ?? 0) + 1, markToken: v[':token'], changedAt: v[':now'] });
      } else items.set(input.Key.entityKey, { ...old, status: v[':status'] });
    }
  };
  const send = jest.fn(async (command: any) => {
    const name: string = command.type ?? command.constructor.name;
    const input = of(command);
    if (name === 'QueryCommand') {
      const v = input.ExpressionAttributeValues;
      return { Items: [...items.values()].filter((i) => i.entityKey >= v[':from'] && i.entityKey <= v[':to']) };
    }
    if (name === 'TransactWriteCommand') {
      for (const t of input.TransactItems) {
        if (t.Put) apply('PutCommand', t.Put);
        if (t.Update) apply('UpdateCommand', t.Update);
        if (t.Delete) apply('DeleteCommand', t.Delete);
      }
    } else if (name === 'BatchWriteCommand') {
      for (const r of Object.values<any[]>(input.RequestItems)[0]) {
        if (r.PutRequest) apply('PutCommand', r.PutRequest);
        if (r.DeleteRequest) apply('DeleteCommand', r.DeleteRequest);
      }
    } else apply(name, input);
    return { Attributes: {} };
  });
  const rows = () => [...items.values()].filter((i) => i.entityKey.startsWith('SCH_ATTEND#'))
    .map(({ tenantId: _t, entityKey: _k, ...rest }) => rest as SchoolAttendance);
  return { items, client: { send } as any, rows };
}

describe('attendance day sheets', () => {
  const svc = new DynamoDBClientService();
  const logger = new Logger('test');
  let t: ReturnType<typeof table>;
  let now: number;
  const readRows = jest.fn(async () => t.rows());
  const read = async () => {
    const day = await openSchoolDays({ tableName: () => 'academics', client: t.client, context: { tenantId: TENANT }, schoolId: SCHOOL, dates: [DATE], readRows, logger });
    return day(DATE);
  };
  /** Past the quiet time, so the next read may save. */
  const settle = () => { now += QUIET_MS + 1; };
  const sheetRead = async () => {
    readRows.mockClear();
    const got = await read();
    return { got, fromRows: readRows.mock.calls.length > 0 };
  };

  beforeEach(async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAttendanceDaySheets: 'on' } });
    t = table();
    now = Date.parse('2026-09-02T00:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    await svc.putItem(t.client, row('a'));
    await svc.putItem(t.client, row('b', { status: 'absent', halfDay: false, derivedFrom: 'section_attendance', dayWeight: 0 }));
    for (const m of t.items.values()) if (m.changedAt) m.changedAt = new Date(now).toISOString();
  });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('saves only after the day has been quiet, then answers as the rows do without reading them', async () => {
    expect((await sheetRead()).fromRows).toBe(true);
    expect(t.items.has(`ATTDAYSHEET#${SCHOOL}#${DATE}`)).toBe(false);
    settle();
    await read();
    const { got, fromRows } = await sheetRead();
    expect(fromRows).toBe(false);
    expect(got).toEqual(t.rows());
  });

  const writes: Array<[string, () => Promise<unknown>]> = [
    ['a new row', () => svc.putItem(t.client, row('c'))],
    ['a correction', () => svc.updateItem(t.client, TENANT, `SCH_ATTEND#${DATE}#a`, 'SET #s = :status', { ':status': 'absent' })],
    ['a delete', () => svc.deleteItem(t.client, TENANT, `SCH_ATTEND#${DATE}#b`)],
    ['a batch', () => svc.batchWriteItems(t.client, [{ DeleteRequest: { Key: { tenantId: TENANT, entityKey: `SCH_ATTEND#${DATE}#a` } } }])],
    ['a transaction put', () => svc.transactWrite(t.client, [{ Put: { TableName: 'academics', Item: row('c') } }])],
    ['a transaction update', () => svc.transactWrite(t.client, [{ Update: { TableName: 'academics', Key: { tenantId: TENANT, entityKey: `SCH_ATTEND#${DATE}#a` }, UpdateExpression: 'SET #s = :status', ExpressionAttributeValues: { ':status': 'absent' } } }])],
    ['a transaction delete', () => svc.transactWrite(t.client, [{ Delete: { TableName: 'academics', Key: { tenantId: TENANT, entityKey: `SCH_ATTEND#${DATE}#a` } } }])],
  ];
  it.each(writes)('reads the rows again after %s', async (_name, write) => {
    settle();
    await read();
    expect((await sheetRead()).fromRows).toBe(false);
    await write();
    const { got, fromRows } = await sheetRead();
    expect(fromRows).toBe(true);
    expect(got).toEqual(t.rows());
  });

  it('fails the write when the mark cannot be changed', async () => {
    const real = t.client.send.getMockImplementation();
    t.client.send.mockImplementation(async (command: any) => {
      if ((command.input ?? command.params ?? command).Key?.entityKey?.startsWith('ATTDAYMARK#')) throw new Error('mark refused');
      return real(command);
    });
    await expect(svc.putItem(t.client, row('c'))).rejects.toThrow('mark refused');
  });

  it('does not use a sheet stored in another format', async () => {
    settle();
    await read();
    t.items.get(`ATTDAYSHEET#${SCHOOL}#${DATE}`).format += 1;
    expect((await sheetRead()).fromRows).toBe(true);
  });

  it('reads the rows when the marks and sheets cannot be read', async () => {
    settle();
    await read();
    const real = t.client.send.getMockImplementation();
    t.client.send.mockImplementation(async (command: any) => {
      if ((command.type ?? command.constructor.name) === 'QueryCommand') throw new Error('throttled');
      return real(command);
    });
    const { got, fromRows } = await sheetRead();
    expect(fromRows).toBe(true);
    expect(got).toEqual(t.rows());
  });

  it('keeps the test-record and soft-delete flags', async () => {
    await svc.putItem(t.client, row('c', { isTestRecord: true, isActive: false }));
    for (const m of t.items.values()) if (m.changedAt) m.changedAt = new Date(now).toISOString();
    settle();
    await read();
    const { got, fromRows } = await sheetRead();
    expect(fromRows).toBe(false);
    expect(got.find((r) => r.studentId === 'c')).toMatchObject({ isTestRecord: true, isActive: false });
  });

  it('does not trust a sheet after the mark was removed and counted again', async () => {
    settle();
    await read();
    const key = `ATTDAYMARK#${DATE}`;
    const { seq } = t.items.get(key);
    t.items.delete(key);
    for (let i = 0; i < seq; i++) await svc.deleteItem(t.client, TENANT, `SCH_ATTEND#${DATE}#none`);
    expect(t.items.get(key).seq).toBe(seq);
    expect((await sheetRead()).fromRows).toBe(true);
  });

  it('rebuilds an old sheet and reports one that no longer matched', async () => {
    settle();
    await read();
    t.items.get(`SCH_ATTEND#${DATE}#a`).status = 'absent';
    expect((await sheetRead()).fromRows).toBe(false);
    now += 31 * 24 * 60 * 60_000;
    const errors = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    expect((await sheetRead()).got).toEqual(t.rows());
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('drift'));
    expect((await sheetRead()).fromRows).toBe(false);
  });

  it('switched off, reads the rows and saves nothing', async () => {
    delete process.env.CORE_FLAGS_JSON;
    settle();
    await read();
    expect((await sheetRead()).fromRows).toBe(true);
    expect([...t.items.keys()].some((k) => k.startsWith('ATTDAYSHEET#'))).toBe(false);
  });

  it('a section-scoped reader gets only their own students from a sheet, as from the rows', async () => {
    const scope = {
      resolveScope: jest.fn<any>().mockResolvedValue({ type: 'sections', studentIds: ['b'] }),
      filterByStudentScope: (s: { studentIds: string[] }, list: Array<{ studentId: string }>) => list.filter((r) => s.studentIds.includes(r.studentId)),
    };
    const db = {
      getClient: jest.fn<any>().mockResolvedValue(t.client),
      getTableName: () => 'academics',
      queryGSI: jest.fn<any>(async (...args: any[]) => ({ items: args[3] === 'SCH_ATTEND#' ? t.rows() : [] })),
    };
    const attendance = new (AttendanceService as any)(db, {}, {}, scope);
    const trends = () => attendance.getStudentTrends(SCHOOL, [], DATE, DATE, { tenantId: TENANT, userId: 'u', jwtToken: 'j' }, { all: true });
    settle();
    const fromRows = await trends();
    db.queryGSI.mockClear();
    const fromSheet = await trends();
    expect(db.queryGSI.mock.calls.filter((c: any[]) => c[3] === 'SCH_ATTEND#')).toHaveLength(0);
    expect(fromSheet).toEqual(fromRows);
    expect(Object.keys(fromSheet.trends)).toEqual(['b']);
  });
});
