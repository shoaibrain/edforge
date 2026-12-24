/** #2499 — the counselor's watch list: who sees it, who changes it, and why each student is on it. */
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { watchListResponseSchema, watchListSettingsSchema } from '@aibrains/shared-types';
import { AttendanceService } from '../attendance/attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { runWithRoleContext } from '../common/role-context';
import { WatchListService } from './watch-list.service';

const mockFlagsOff = new Set<string>();
jest.mock('@app/common-utils', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@app/common-utils');
  return { ...actual, academicFlagOn: jest.fn(async (key: string) => !mockFlagsOff.has(key)), localIsoDate: () => '2026-12-23' };
});

const span = (from = '2026-04-01', to = '2027-03-31') => [{ from, to }];
const DECEMBER = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
const NOVEMBER = ['2026-11-30'];

/** Roles held at the school, by user. `undefined` is no role (never held, ended or revoked). */
const HELD: Record<string, string[] | undefined> = {
  counselor: ['Counselor'],
  other: ['Counselor'],
  // Counselor is not the primary role.
  both: ['Teacher', 'Counselor'],
  principal: ['Principal'],
  vice: ['VicePrincipal'],
  teacher: ['Teacher'],
  office: ['Staff'],
  nurse: ['Nurse'],
  accountant: ['Accountant'],
  parent: ['Parent'],
  student: ['Student'],
  ended: undefined,
};

const ctx = (userId: string, role = 'TenantUser') => ({ tenantId: 't', userId, jwtToken: 'j', role }) as never;
const counselor = ctx('counselor');
const admin = ctx('admin', 'TenantAdmin');

function fakeTable() {
  const rows = new Map<string, any>();
  const enrollments = [
    { sectionId: 'sec-1', studentId: 'a', academicYearId: 'y1' },
    { sectionId: 'sec-1', studentId: 'b', academicYearId: 'y1' },
    { sectionId: 'sec-2', studentId: 'a', academicYearId: 'y1' },
    { sectionId: 'sec-old', studentId: 'a', academicYearId: 'y0' },
  ];
  const sections = [
    { sectionId: 'sec-1', sectionNumber: '9A', gradeLevel: '9', courseName: 'Homeroom', keepsDailyRegister: true },
    { sectionId: 'sec-2', sectionNumber: 'Maths 9 C', gradeLevel: '9', courseName: 'Maths' },
  ];
  const holds = (put: any) => {
    const old = rows.get(put.Item.entityKey);
    const c = put.ConditionExpression as string;
    if (c === 'attribute_not_exists(entityKey)') return !old;
    if (c === 'attribute_not_exists(entityKey) OR isActive = :no') return !old || old.isActive === false;
    if (c === 'isActive = :yes') return old?.isActive === true;
    if (c === '#v = :v') return old?.version === put.ExpressionAttributeValues[':v'];
    throw new Error(`unknown condition ${c}`);
  };
  return {
    rows,
    client: {
      getClient: jest.fn(async () => ({})),
      getTableName: () => 'table',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key) ?? null),
      query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix)) })),
      queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({
        items: sk === 'SECTION#' ? sections : enrollments.filter((e) => `SEC_ENROLL#${e.sectionId}#`.startsWith(sk)),
      })),
      transactWrite: jest.fn(async (_c: unknown, items: any[]) => {
        if (!holds(items[0].Put)) throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
        for (const { Put } of items) rows.set(Put.Item.entityKey, Put.Item);
      }),
    },
  };
}

describe('WatchListService', () => {
  let table: ReturnType<typeof fakeTable>;
  let service: WatchListService;
  let attendance: any;
  let identity: any;

  beforeEach(() => {
    mockFlagsOff.clear();
    table = fakeTable();
    identity = {
      getUserRole: jest.fn(async (userId: string) => (HELD[userId] ? { role: HELD[userId]![0], roles: HELD[userId] } : null)),
      getUserDisplayName: jest.fn(async (userId: string) => `name of ${userId}`),
      getTenantTimezone: jest.fn(async () => 'UTC'),
      getAcademicYears: jest.fn(async () => [{ yearId: 'y1', startDate: '2026-04-01', endDate: '2027-03-31' }]),
    };
    attendance = Object.create(AttendanceService.prototype);
    attendance.logger = { warn: jest.fn(), debug: jest.fn() };
    attendance.identityClient = identity;
    attendance.dynamoDBClient = table.client;
    attendance.schoolCalendar = {
      calendarSystem: jest.fn(async () => 'gregorian'),
      range: jest.fn(async () => ({ days: [...NOVEMBER, ...DECEMBER].map((date) => ({ date, isInstructionalDay: true })) })),
    };
    attendance.countingPolicy = jest.fn(async () => undefined);
    attendance.yearMembers = jest.fn(async () => new Map([
      ['a', { gradeLevel: '9', spans: span() }],
      ['b', { gradeLevel: '10', spans: span() }],
      ['c', { gradeLevel: '9', spans: span() }],
      ['gone', { gradeLevel: '9', spans: span('2026-04-01', '2026-12-01') }],
    ]));
    // a: 4 of 12 December days absent. b: present every day. c: 3 marked days, all absent.
    const mark = (studentId: string, date: string, status: string) => ({ studentId, date, status });
    attendance.schoolDayRecords = jest.fn(async (_c: unknown, _s: string, dates: string[]) => {
      const byStudent = new Map<string, any[]>([
        ['a', dates.map((d) => mark('a', d, d >= '2026-12-09' ? 'absent' : 'present'))],
        ['b', dates.map((d) => mark('b', d, 'present'))],
        ['c', dates.slice(-3).map((d) => mark('c', d, 'absent'))],
      ]);
      return { byStudent, partial: false };
    });
    attendance.resolveStudentNames = jest.fn(async () => new Map([['a', 'Ava Park'], ['b', 'Ben Ng'], ['c', 'Cal Roe']]));
    service = new WatchListService(table.client as never, identity, attendance, new AcademicAuditService(table.client as never));
    service.isReviewLocked = async () => false;
  });

  const save = (rules: Record<string, number>, viewers: string[] = []) =>
    service.putSettings('sch', { rules, viewers, version: 0 } as never, admin);
  const list = (who: never = counselor) => service.list('sch', { limit: 50, offset: 0 }, who);
  const ids = async (who: never = counselor) => (await list(who)).items.map((i) => i.studentId);
  const refusal = (p: Promise<unknown>) => p.then(() => 'allowed', (e: { getResponse?: () => { code?: string } }) => e.getResponse?.().code ?? 'other');

  it('is 404 WATCH_LIST_DISABLED on every call, before any read, while the switch is off', async () => {
    mockFlagsOff.add('acadWatchList');
    const calls = [
      list(), service.classCounts('sch', counselor), service.add('sch', 'a', counselor), service.remove('sch', 'a', counselor),
      service.getSettings('sch', admin), save({}),
    ];
    for (const call of calls) expect(await refusal(call)).toBe('WATCH_LIST_DISABLED');
    expect(identity.getUserRole).not.toHaveBeenCalled();
    expect(table.client.getClient).not.toHaveBeenCalled();
  });

  it.each(['principal', 'vice', 'teacher', 'office', 'nurse', 'accountant', 'parent', 'student', 'ended'])(
    'refuses %s every call while the school lists no viewer',
    async (who) => {
      const c = ctx(who);
      for (const call of [list(c), service.classCounts('sch', c), service.add('sch', 'a', c), service.remove('sch', 'a', c), service.getSettings('sch', c)]) {
        expect(await refusal(call)).toBe('WATCH_LIST_NOT_ALLOWED');
      }
      expect(table.client.query).not.toHaveBeenCalled();
    },
  );

  it.each(['Parent', 'Student'])('refuses a counselor acting as %s', async (acting) => {
    await runWithRoleContext(acting, async () => expect(await refusal(list())).toBe('WATCH_LIST_NOT_ALLOWED'));
  });

  it('refuses a review account', async () => {
    service.isReviewLocked = async () => true;
    expect(await refusal(list())).toBe('WATCH_LIST_NOT_ALLOWED');
  });

  it('is 503 when the role cannot be read', async () => {
    identity.getUserRole.mockRejectedValueOnce(new Error('down'));
    await expect(list()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('counts a counselor role that is not the primary one', async () => {
    await expect(service.add('sch', 'a', ctx('both'))).resolves.toMatchObject({ studentId: 'a' });
    expect(await ids(ctx('both'))).toEqual(['a']);
  });

  it('matches nothing and reads no attendance until the school sets a line', async () => {
    expect(await list()).toMatchObject({ rules: {}, items: [], total: 0 });
    expect(attendance.schoolDayRecords).not.toHaveBeenCalled();
  });

  it('says which rule put each student there, with the figure and the line', async () => {
    await save({ attendanceBelowPct: 80, absentDaysThisMonth: 3 });
    const out = await list();
    expect(watchListResponseSchema.strict().safeParse(out).error?.issues).toBeUndefined();
    expect(out.items.map((i) => [i.studentName, i.reasons])).toEqual([
      ['Ava Park', [
        { rule: 'attendance_below', value: 69.23, line: 80 },
        { rule: 'absent_days', value: 4, line: 3 },
      ]],
      // c has 3 marked days: too few for a percentage, enough absences this month.
      ['Cal Roe', [{ rule: 'absent_days', value: 3, line: 3 }]],
    ]);
  });

  it('keeps the line itself out: below means below, "days" means at or above', async () => {
    await save({ attendanceBelowPct: 69, absentDaysThisMonth: 5 });
    expect(await ids()).toEqual([]);
  });

  it('weighs a flagged half day as half, as the student record does', async () => {
    attendance.schoolDayRecords.mockImplementationOnce(async (_c: unknown, _s: string, dates: string[]) => ({
      byStudent: new Map([['b', dates.map((date) => ({ studentId: 'b', date, status: 'present', halfDay: true }))]]),
      partial: false,
    }));
    await save({ attendanceBelowPct: 80 });
    expect((await list()).items).toMatchObject([{ studentId: 'b', reasons: [{ rule: 'attendance_below', value: 50, line: 80 }] }]);
  });

  it('adds once, shows the addition only to its counselor, and keeps the ended row', async () => {
    const first = await service.add('sch', 'b', counselor);
    await expect(service.add('sch', 'b', counselor)).resolves.toEqual(first);
    expect(await list()).toMatchObject({ items: [{ studentId: 'b', reasons: [{ rule: 'added', addedBy: 'counselor', mine: true }] }] });
    expect(await ids(ctx('other'))).toEqual([]);
    await service.remove('sch', 'b', ctx('other'));
    expect(await ids()).toEqual(['b']);

    await service.remove('sch', 'b', counselor);
    await service.remove('sch', 'b', counselor);
    expect(await ids()).toEqual([]);
    expect(table.rows.get('WATCH_ENTRY#sch#counselor#b')).toMatchObject({ isActive: false, endedAt: expect.any(String) });
    await service.add('sch', 'b', counselor);
    expect(await ids()).toEqual(['b']);
  });

  it('is 404 for a student who is not enrolled at the school today', async () => {
    await expect(service.add('sch', 'gone', counselor)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.add('sch', 'nobody', counselor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('gives the tenant admin every addition with who added', async () => {
    await service.add('sch', 'a', counselor);
    await service.add('sch', 'a', ctx('other'));
    const [item] = (await list(admin)).items;
    expect(item.reasons).toMatchObject([
      { rule: 'added', addedByName: 'name of counselor', mine: false },
      { rule: 'added', addedByName: 'name of other', mine: false },
    ]);
  });

  it('never refuses the tenant admin: they add, and their remove ends every addition of the student', async () => {
    await service.add('sch', 'a', counselor);
    await service.add('sch', 'a', ctx('other'));
    await service.add('sch', 'b', counselor);
    await expect(service.add('sch', 'c', admin)).resolves.toMatchObject({ studentId: 'c' });
    expect(await ids(admin)).toEqual(['a', 'b', 'c']);
    expect(await ids()).toEqual(['a', 'b']);

    await service.remove('sch', 'a', admin);
    await service.remove('sch', 'a', admin);
    expect(await ids(admin)).toEqual(['b', 'c']);
    expect(await ids(ctx('other'))).toEqual([]);
    const removed = [...table.rows.values()].filter((r) => r.action === 'watch_list.removed');
    expect(removed.map((r) => r.changedBy)).toEqual(['admin', 'admin']);
  });

  it('leaves out an added student who has since left', async () => {
    await service.add('sch', 'a', counselor);
    await service.add('sch', 'b', counselor);
    attendance.yearMembers.mockResolvedValue(new Map([
      ['a', { gradeLevel: '9', spans: span('2026-04-01', '2026-12-22') }],
      ['b', { gradeLevel: '10', spans: span() }],
    ]));
    expect(await ids()).toEqual(['b']);
    expect(await ids(admin)).toEqual(['b']);
  });

  it('keeps what a counselor added readable by the admin after their role ends', async () => {
    await service.add('sch', 'a', ctx('other'));
    identity.getUserRole.mockResolvedValueOnce(null);
    expect(await refusal(list(ctx('other')))).toBe('WATCH_LIST_NOT_ALLOWED');
    expect(await ids(admin)).toEqual(['a']);
  });

  it('lets a principal or vice principal read only when the school lists that role, and never change', async () => {
    await service.add('sch', 'a', counselor);
    await save({}, ['Principal']);
    expect(await ids(ctx('principal'))).toEqual(['a']);
    expect(await refusal(list(ctx('vice')))).toBe('WATCH_LIST_NOT_ALLOWED');
    expect(await refusal(service.add('sch', 'b', ctx('principal')))).toBe('WATCH_LIST_COUNSELOR_ONLY');
    expect(await refusal(service.getSettings('sch', ctx('principal')))).toBe('WATCH_LIST_ADMIN_ONLY');
    expect(await refusal(service.getSettings('sch', counselor))).toBe('WATCH_LIST_ADMIN_ONLY');
  });

  it('versions the settings and refuses a stale save', async () => {
    const saved = await save({ attendanceBelowPct: 80 }, ['Principal', 'Principal']);
    expect(saved).toEqual({ rules: { attendanceBelowPct: 80 }, viewers: ['Principal'], version: 1 });
    await expect(save({ attendanceBelowPct: 90 })).rejects.toBeInstanceOf(ConflictException);
    await expect(service.getSettings('sch', admin)).resolves.toEqual(saved);
    expect(watchListSettingsSchema.safeParse({ rules: { resultBelowPct: 40 }, viewers: [], version: 0 }).success).toBe(false);
    expect(watchListSettingsSchema.safeParse({ rules: {}, viewers: ['Teacher'], version: 0 }).success).toBe(false);
  });

  it('counts listed students per class of this year, and filters the list by class', async () => {
    await service.add('sch', 'a', counselor);
    await service.add('sch', 'c', counselor);
    await expect(service.classCounts('sch', counselor)).resolves.toEqual({ items: [{ sectionId: 'sec-1', count: 1 }, { sectionId: 'sec-2', count: 1 }] });
    const out = await service.list('sch', { sectionId: 'sec-1', limit: 50, offset: 0 }, counselor);
    expect(out.items.map((i) => i.studentId)).toEqual(['a']);
  });

  it('keeps its audit rows out of the academic audit and names no student in them', async () => {
    await service.add('sch', 'a', counselor);
    await service.remove('sch', 'a', counselor);
    await save({ attendanceBelowPct: 80 });
    const audits = [...table.rows.values()].filter((r) => r.entityType.includes('AUDIT'));
    expect(audits.map((r) => r.action).sort()).toEqual(['watch_list.added', 'watch_list.removed', 'watch_list.settings_changed']);
    for (const row of audits) {
      expect(row.entityType).toBe('WATCH_LIST_AUDIT');
      expect(row.entityKey.startsWith('AUDIT#WATCH#')).toBe(true);
      expect(row.gsi1sk.startsWith('AUDIT#WATCH#')).toBe(true);
      expect(JSON.stringify(row)).not.toContain('Ava');
    }
  });

  it('reads the whole school whatever class scope the caller has', async () => {
    await service.add('sch', 'a', ctx('both'));
    expect(attendance.yearMembers).toHaveBeenLastCalledWith(expect.anything(), 'sch', 'y1', expect.anything(), { wholeSchool: true });
  });

  it('gives the class letter of the register classroom, and counts the caller\'s own additions', async () => {
    await service.add('sch', 'a', counselor);
    await service.add('sch', 'c', ctx('other'));
    await save({ absentDaysThisMonth: 3 });
    const out = await list();
    expect(out.items.map((i) => [i.studentId, i.sectionLetter])).toEqual([['a', 'A'], ['c', undefined]]);
    expect(out).toMatchObject({ total: 2, mineTotal: 1 });
  });

  it('pages by name', async () => {
    await service.add('sch', 'c', counselor);
    await service.add('sch', 'a', counselor);
    const out = await service.list('sch', { limit: 1, offset: 0 }, counselor);
    expect(out).toMatchObject({ total: 2, hasMore: true, items: [{ studentName: 'Ava Park' }] });
  });
});
