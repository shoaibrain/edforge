import { SchoolAttendancDerivationService } from './school-attendance-derivation.service';

const DATE = '2026-12-10';
const day = (over = {}) => ({
  schoolId: 'sch', studentId: 'st', date: DATE, academicYearId: 'y1', policy: 'daily_presence', version: 2,
  sections: { a: { status: 'late', attendingSince: 't', version: 1 } }, ownerSectionId: 'a',
  schoolDay: { status: 'present', weight: 1, ownerStatus: 'late' }, ...over,
});

function build(rows: { day?: any; school?: any; mark?: any }) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => {
      if (key.startsWith('ATTEND_DAY#')) return rows.day ?? null;
      if (key.startsWith('SEC_ATTEND#')) return rows.mark ?? null;
      return rows.school ?? null;
    }),
    transactWrite: jest.fn(),
    updateItem: jest.fn(async () => ({})),
  };
  return { ddb, service: new SchoolAttendancDerivationService(ddb, {} as any) };
}

describe('the school day is the day-state projection (#1657)', () => {
  it('creates the row from the day-state: owner, weight and the section year, read strongly consistently', async () => {
    const { ddb, service } = build({ day: day(), mark: { studentName: 'Asha' } });
    const row = await service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1');
    expect(ddb.getItem.mock.calls.filter((c: any[]) => !String(c[2]).startsWith('SEC_ATTEND#')).every((c: any[]) => c[3] === true)).toBe(true);
    expect(row).toMatchObject({ status: 'present', ownerSectionId: 'a', dayWeight: 1, academicYearId: 'y1', studentName: 'Asha', derivedFrom: 'section_attendance', version: 1 });
    expect(ddb.transactWrite.mock.calls[0][1][0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
  });

  it('updates a derived row conditioned on its version, and leaves an unchanged one alone', async () => {
    const derived = { schoolAttendanceId: 'x', derivedFrom: 'section_attendance', status: 'absent', version: 4, createdAt: 'c' };
    const a = build({ day: day(), school: derived });
    await a.service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1');
    expect(a.ddb.transactWrite.mock.calls[0][1][0].Put).toMatchObject({ ConditionExpression: '#version = :v', ExpressionAttributeValues: { ':v': 4 }, Item: { status: 'present', version: 5, schoolAttendanceId: 'x' } });
    const b = build({ day: day(), school: { ...derived, status: 'present', ownerSectionId: 'a', dayWeight: 1 } });
    await b.service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1');
    expect(b.ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a day with no marks left removes the derived row', async () => {
    const { ddb, service } = build({ day: day({ sections: {}, schoolDay: undefined, ownerSectionId: undefined }), school: { derivedFrom: 'section_attendance', status: 'present', version: 2 } });
    expect(await service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1')).toBeNull();
    expect(ddb.transactWrite.mock.calls[0][1][0].Delete).toMatchObject({ ConditionExpression: '#version = :v' });
  });

  it('a direct row is never overwritten: a disagreement flags DIRECT_WITH_SECTIONS, a resolved row is left alone', async () => {
    const a = build({ day: day(), school: { derivedFrom: 'direct', status: 'absent', version: 1 } });
    await a.service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1');
    expect(a.ddb.transactWrite).not.toHaveBeenCalled();
    expect(a.ddb.updateItem.mock.calls[0][3]).toContain('legacyConflict = :conflict');
    expect(a.ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':conflict': 'DIRECT_WITH_SECTIONS', ':sds': 'present' });
    const b = build({ day: day(), school: { derivedFrom: 'direct', status: 'absent', version: 1, resolution: { decision: 'keep_direct' } } });
    await b.service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1');
    expect(b.ddb.updateItem).not.toHaveBeenCalled();
    const c = build({ day: day(), school: { derivedFrom: 'direct', status: 'present', version: 1 } });
    await c.service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1');
    expect(c.ddb.updateItem).not.toHaveBeenCalled();
  });

  it('a lost version race re-reads and re-applies', async () => {
    const { ddb, service } = build({ day: day() });
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }));
    await service.projectDayState('t1', 'st', 'sch', DATE, 'jwt', 'u1');
    expect(ddb.transactWrite).toHaveBeenCalledTimes(2);
  });
});
