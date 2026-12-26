/** #1628 R4B-3: GET /academics/attendance — status filter, classrooms, paging and the guardian to call. */
import { BadRequestException } from '@nestjs/common';
import { listAttendance, parseStatuses } from './attendance-list';
import { guardianToCall } from './guardian-contact';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const DATE = '2026-12-08';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const schoolRow = (n: number, status: string) => ({
  schoolAttendanceId: U(100 + n), studentId: U(n), schoolId: U(900), date: DATE, status, createdAt: 'c', updatedAt: 'u',
});
const sectionRow = (n: number, sectionId: string, status: string) => ({
  sectionAttendanceId: U(200 + n), studentId: U(n), schoolId: U(900), sectionId, date: DATE, status, createdAt: 'c', updatedAt: 'u',
});

function make(opts: { scope?: any; staffId?: string; rows?: any[]; students?: any[]; contacts?: any[]; sections?: any[] } = {}) {
  const page = { items: opts.rows ?? [], hasMore: true, lastEvaluatedKey: 'next-cursor' };
  const ddb = {
    getSystemClient: () => ({}),
    query: async () => ({ items: [] }),
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: unknown, index: string, _pk: string, sk: string) =>
      index === 'GSI1' ? { items: opts.sections ?? [], hasMore: false } : page),
    queryGSIFilled: jest.fn(async () => page),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      keys[0].entityKey.startsWith('STUDENT#') ? opts.students ?? [] : opts.contacts ?? []),
  };
  const scope = opts.scope ?? { type: 'school' };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (sc: any, id: string) => sc.type === 'school' || sc.sectionIds.includes(id),
    filterByStudentScope: (sc: any, items: any[]) => (sc.type === 'school' ? items : items.filter((i) => sc.studentIds.includes(i.studentId))),
  };
  const identityClient = { getOwnStaffId: jest.fn().mockResolvedValue({ staffId: opts.staffId, failed: false }) };
  return { deps: { dynamoDBClient: ddb, dataScope, identityClient } as any, ddb };
}

describe('listAttendance (R4B-3)', () => {
  it('filters the school day by status with a filled page and returns the next cursor', async () => {
    const { deps, ddb } = make({ rows: [schoolRow(1, 'absent'), schoolRow(2, 'late')] });
    const out = await listAttendance(deps, { schoolId: 's', date: DATE, status: 'absent,late', limit: 25 }, ctx);
    const call = ddb.queryGSIFilled.mock.calls[0] as any[];
    expect(call[3]).toBe('SCH_ATTEND#');
    expect(call[5]).toBe('#status IN (:st0, :st1)');
    expect(call[6]).toEqual({ ':st0': 'absent', ':st1': 'late' });
    expect(call[8]).toBe(25);
    expect(out).toMatchObject({ hasMore: true, lastEvaluatedKey: 'next-cursor' });
    expect(out.items.map((i) => [i.studentId, i.status, i.attendanceType])).toEqual([[U(1), 'absent', 'daily'], [U(2), 'late', 'daily']]);
  });

  it('without a status filter reads one plain page, as before', async () => {
    const { deps, ddb } = make({ rows: [schoolRow(1, 'present')] });
    await listAttendance(deps, { schoolId: 's', date: DATE }, ctx);
    expect(ddb.queryGSI).toHaveBeenCalled();
    expect(ddb.queryGSIFilled).not.toHaveBeenCalled();
  });

  it('refuses an unknown status, a bad date and a bad cursor', async () => {
    const { deps } = make();
    await expect(listAttendance(deps, { schoolId: 's', date: DATE, status: 'missing' }, ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(listAttendance(deps, { schoolId: 's', date: '08/12/2026' }, ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(listAttendance(deps, { schoolId: 's', date: DATE, cursor: '%%%' }, ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(parseStatuses('absent, late,absent')).toEqual(['absent', 'late']);
  });

  it('teacher=me reads the classroom records of the classrooms the caller teaches that day', async () => {
    const sections = [
      { entityType: 'SECTION', sectionId: 'mine', staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] },
      { entityType: 'SECTION', sectionId: 'also-mine', staff: [{ staffId: 'me', classroomPosition: 'AssistantTeacher' }] },
      { entityType: 'SECTION', sectionId: 'not-mine', staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }] },
    ];
    const { deps, ddb } = make({ staffId: 'me', sections, rows: [sectionRow(1, 'mine', 'absent')] });
    const out = await listAttendance(deps, { schoolId: 's', date: DATE, teacher: 'me', status: 'absent' }, ctx);
    const call = ddb.queryGSIFilled.mock.calls[0] as any[];
    expect(call[3]).toBe('SEC_ATTEND#');
    expect(call[5]).toContain('sectionId IN (:sec0, :sec1)');
    expect(call[6]).toMatchObject({ ':sec0': 'mine', ':sec1': 'also-mine' });
    expect(out.items[0]).toMatchObject({ sectionId: 'mine', attendanceType: 'period' });
  });

  it('teacher=me with no staff record, or a classroom outside the scope, returns nothing without reading', async () => {
    const none = make({});
    expect((await listAttendance(none.deps, { schoolId: 's', date: DATE, teacher: 'me' }, ctx)).items).toEqual([]);
    const outside = make({ scope: { type: 'section', sectionIds: ['mine'], studentIds: [] } });
    expect((await listAttendance(outside.deps, { schoolId: 's', date: DATE, sectionId: 'other' }, ctx)).items).toEqual([]);
    expect(outside.ddb.queryGSI.mock.calls.filter((c: any[]) => c[1] === 'GSI3')).toHaveLength(0);
  });

  it('one classroom uses its own sort-key prefix', async () => {
    const { deps, ddb } = make({ rows: [] });
    await listAttendance(deps, { schoolId: 's', date: DATE, sectionId: 'sec-1' }, ctx);
    expect((ddb.queryGSI.mock.calls[0] as any[])[3]).toBe('SEC_ATTEND#sec-1#');
  });

  it('a teacher sees only students in scope', async () => {
    const { deps } = make({ scope: { type: 'section', sectionIds: [], studentIds: [U(2)] }, rows: [schoolRow(1, 'absent'), schoolRow(2, 'absent')] });
    const out = await listAttendance(deps, { schoolId: 's', date: DATE }, ctx);
    expect(out.items.map((i) => i.studentId)).toEqual([U(2)]);
  });

  it('include=guardianContact takes the Contact when linked, else the guardian row', async () => {
    const students = [
      { studentId: U(1), guardians: [
        { guardianId: 'g0', relationship: 'father', firstName: 'Old', lastName: 'Name', phone: '000', isPrimary: false },
        { guardianId: 'g1', relationship: 'mother', firstName: 'Row', lastName: 'Name', phone: '111', isPrimary: true, contactId: 'c1' },
      ] },
      { studentId: U(2), guardians: [{ guardianId: 'g2', relationship: 'uncle', firstName: 'Only', lastName: 'Row', phone: '222', isPrimary: false }] },
      { studentId: U(3), guardians: [{ guardianId: 'g3', firstName: 'Hidden', lastName: 'X', isPrimary: true, contactRestricted: true }] },
    ];
    const contacts = [{ contactId: 'c1', firstName: 'Fresh', lastName: 'Contact', phone: '999', isActive: true }];
    const { deps } = make({ rows: [schoolRow(1, 'absent'), schoolRow(2, 'absent'), schoolRow(3, 'absent')], students, contacts });
    const out = await listAttendance(deps, { schoolId: 's', date: DATE, include: 'guardianContact' }, ctx);
    expect(out.items.map((i) => i.guardianContact)).toEqual([
      { name: 'Fresh Contact', relationship: 'mother', phone: '999', source: 'contact' },
      { name: 'Only Row', relationship: 'uncle', phone: '222', source: 'guardian' },
      null,
    ]);
  });

  it('without include, no guardian lookup and no guardianContact key', async () => {
    const { deps, ddb } = make({ rows: [schoolRow(1, 'absent')] });
    const out = await listAttendance(deps, { schoolId: 's', date: DATE }, ctx);
    expect(ddb.batchGetItems).not.toHaveBeenCalled();
    expect(out.items[0]).not.toHaveProperty('guardianContact');
  });

  it('guardianToCall prefers the primary guardian and skips restricted ones', () => {
    expect(guardianToCall({ guardians: [{ guardianId: 'a', isPrimary: true, contactRestricted: true }, { guardianId: 'b', isPrimary: false }] } as any)?.guardianId).toBe('b');
    expect(guardianToCall(undefined)).toBeUndefined();
  });
});

describe('listAttendance by saved group (#1948)', () => {
  it('keeps only the group\'s students on that day, resolved under the caller', async () => {
    const { deps } = make({ rows: [schoolRow(1, 'absent'), schoolRow(2, 'absent'), schoolRow(3, 'present')] });
    const resolveGroupStudentIds = jest.fn().mockResolvedValue([U(1), U(3)]);
    deps.peopleGroups = { resolveGroupStudentIds };
    const out = await listAttendance(deps, { schoolId: 's', date: DATE, groupId: U(50) }, ctx);
    expect(resolveGroupStudentIds).toHaveBeenCalledWith('s', U(50), ctx, DATE);
    expect(out.items.map((i) => i.studentId)).toEqual([U(1), U(3)]);
    expect(out.hasMore).toBe(true);
  });

  it('an empty group reads nothing; without the resolver the filter is refused', async () => {
    const { deps, ddb } = make({ rows: [schoolRow(1, 'absent')] });
    deps.peopleGroups = { resolveGroupStudentIds: jest.fn().mockResolvedValue([]) };
    expect(await listAttendance(deps, { schoolId: 's', date: DATE, groupId: U(50) }, ctx)).toEqual({ items: [], hasMore: false });
    expect(ddb.queryGSI).not.toHaveBeenCalled();
    const bare = make().deps;
    await expect(listAttendance(bare, { schoolId: 's', date: DATE, groupId: U(50) }, ctx)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('listAttendance by studentId', () => {
  /** A date partition that honours the sort-key condition and the value filters the list sends. */
  function table(scope?: any) {
    const rows = [
      ...[1, 2].map((n) => ({ ...schoolRow(n, 'absent'), gsi3sk: `SCH_ATTEND#${U(n)}` })),
      ...['sec-1', 'sec-2'].flatMap((sec) => [1, 2].map((n) => ({ ...sectionRow(n, sec, 'absent'), gsi3sk: `SEC_ATTEND#${sec}#${U(n)}` }))),
    ];
    const sections = ['sec-1', 'sec-2'].map((sectionId) => ({ entityType: 'SECTION', sectionId, staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] }));
    const made = make({ scope, staffId: 'me' });
    const read = (sk: string, op: string, filter?: string, values: Record<string, unknown> = {}) => ({
      items: rows.filter((r) =>
        (op === 'eq' ? r.gsi3sk === sk : r.gsi3sk.startsWith(sk))
        && (!filter?.includes('studentId = :studentId') || r.studentId === values[':studentId'])),
      hasMore: false,
    });
    made.ddb.queryGSI.mockImplementation((async (_c: unknown, index: string, _pk: string, sk: string, op: string, filter?: string, values?: Record<string, unknown>) =>
      index === 'GSI1' ? { items: sections, hasMore: false } : read(sk, op, filter, values)) as any);
    made.ddb.queryGSIFilled.mockImplementation((async (_c: unknown, _i: string, _pk: string, sk: string, op: string, filter?: string, values?: Record<string, unknown>) =>
      read(sk, op, filter, values)) as any);
    return made;
  }
  const marks = (out: { items: Array<{ studentId: string; sectionId?: string }> }) => out.items.map((i) => [i.studentId, i.sectionId]);

  it.each([
    ['the school day', {}, [[U(2), undefined]]],
    ['the school day with a status', { status: 'absent' }, [[U(2), undefined]]],
    ['one classroom', { sectionId: 'sec-1' }, [[U(2), 'sec-1']]],
    ['several classrooms', { teacher: 'me' as const }, [[U(2), 'sec-1'], [U(2), 'sec-2']]],
  ])('returns only that student\'s marks: %s', async (_name, extra, expected) => {
    const { deps } = table();
    const out = await listAttendance(deps, { schoolId: 's', date: DATE, studentId: U(2), ...extra }, ctx);
    expect(marks(out)).toEqual(expected);
    expect(out.hasMore).toBe(false);
  });

  it('reads the school day of one student by its whole key, so another id that starts the same cannot match', async () => {
    const { deps } = table();
    const out = await listAttendance(deps, { schoolId: 's', date: DATE, studentId: U(2).slice(0, -1) }, ctx);
    expect(out.items).toEqual([]);
  });

  it('never widens what the caller may read', async () => {
    const { deps } = table({ type: 'section', sectionIds: ['sec-1'], studentIds: [U(1)] });
    expect((await listAttendance(deps, { schoolId: 's', date: DATE, studentId: U(2) }, ctx)).items).toEqual([]);
  });
});
