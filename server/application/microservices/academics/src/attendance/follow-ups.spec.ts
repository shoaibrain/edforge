/** #2393 — the counselor's follow-ups: absences over the last school days that nothing explains. */
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AttendanceService } from './attendance.service';
import { attendanceFollowUpsResponseSchema } from '@aibrains/shared-types';
import { bareAbsences, followUpItems, sortFollowUps } from './follow-ups';

const mockFlagsOff = new Set<string>();
jest.mock('@app/common-utils', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@app/common-utils');
  return { ...actual, academicFlagOn: jest.fn(async (key: string) => !mockFlagsOff.has(key)), localIsoDate: () => '2026-12-23' };
});

const DAYS = ['2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23'];
const member = (gradeLevel = '9') => ({ gradeLevel, spans: [{ from: '2026-04-01', to: '2027-03-31' }] });
const rec = (studentId: string, date: string, status: string, extra: Record<string, unknown> = {}) => ({ studentId, date, status, ...extra });
const group = (rows: ReturnType<typeof rec>[]) => {
  const m = new Map<string, ReturnType<typeof rec>[]>();
  for (const r of rows) m.set(r.studentId, [...(m.get(r.studentId) ?? []), r]);
  return m;
};

describe('bareAbsences', () => {
  it('keeps absent days with no reason or note, inside the membership span', () => {
    const members = new Map([['a', member()], ['b', { gradeLevel: '9', spans: [{ from: '2026-12-22', to: '2027-03-31' }] }]]);
    const byStudent = group([
      rec('a', '2026-12-21', 'absent'),
      rec('a', '2026-12-22', 'absent', { reason: 'sick' }),
      rec('a', '2026-12-23', 'absent', { note: 'mother called' }),
      rec('a', '2026-12-18', 'excused'),
      rec('a', '2026-12-17', 'absent', { reason: '  ' }),
      rec('b', '2026-12-21', 'absent'),
      rec('b', '2026-12-23', 'absent'),
    ]);
    expect(bareAbsences(DAYS, members, byStudent)).toEqual([
      { studentId: 'a', date: '2026-12-21' },
      { studentId: 'a', date: '2026-12-17' },
      { studentId: 'b', date: '2026-12-23' },
    ]);
  });
});

describe('followUpItems', () => {
  const members = new Map([['a', member()], ['b', member('10')], ['c', member()]]);

  it('dates the run of unexplained absences that ends on the latest marked day', () => {
    const byStudent = group([
      rec('a', '2026-12-17', 'absent'), rec('a', '2026-12-18', 'present'),
      rec('a', '2026-12-21', 'absent'), rec('a', '2026-12-22', 'absent'),
      rec('b', '2026-12-21', 'absent'), rec('b', '2026-12-23', 'present'),
      rec('c', '2026-12-21', 'absent'), rec('c', '2026-12-23', 'absent'),
    ]);
    const unexplained = new Set(['a#2026-12-17', 'a#2026-12-21', 'a#2026-12-22', 'b#2026-12-21', 'c#2026-12-21', 'c#2026-12-23']);
    const items = followUpItems(DAYS, '2026-12-23', members, byStudent, unexplained);
    expect(items.find((i) => i.studentId === 'a')).toMatchObject({ absentDates: ['2026-12-17', '2026-12-21', '2026-12-22'], since: '2026-12-21', absentToday: false });
    expect(items.find((i) => i.studentId === 'b')).toMatchObject({ absentDates: ['2026-12-21'], since: null, gradeLevel: '10' });
    // c was not marked on the 22nd: the run stops at the unmarked day.
    expect(items.find((i) => i.studentId === 'c')).toMatchObject({ since: '2026-12-23', absentToday: true });
  });

  it('leaves out a student whose absences are all explained', () => {
    const byStudent = group([rec('a', '2026-12-23', 'absent')]);
    expect(followUpItems(DAYS, '2026-12-23', members, byStudent, new Set())).toEqual([]);
  });
});

describe('sortFollowUps', () => {
  it('puts absent today first, then most days, then earliest since, then name', () => {
    const it = (studentId: string, studentName: string, absentDates: string[], since: string | null, absentToday: boolean) =>
      ({ studentId, studentName, reason: 'absent_no_note' as const, absentDates, since, absentToday });
    const sorted = sortFollowUps([
      it('1', 'Zoe', ['2026-12-21'], null, false),
      it('2', 'Ava', ['2026-12-21', '2026-12-22'], '2026-12-21', false),
      it('3', 'Ben', ['2026-12-23'], '2026-12-23', true),
      it('4', 'Cal', ['2026-12-21', '2026-12-22'], '2026-12-17', false),
    ]);
    expect(sorted.map((s) => s.studentId)).toEqual(['3', '4', '2', '1']);
  });
});

describe('AttendanceService.getFollowUps', () => {
  let svc: any;
  let send: jest.Mock<any>;
  let queryGSI: jest.Mock<any>;

  beforeEach(() => {
    mockFlagsOff.clear();
    send = jest.fn<any>().mockResolvedValue({ Items: [
      { entityType: 'STUDENT_LEAVE', schoolId: 'sch', studentId: 'b', fromDate: '2026-12-22', toDate: '2026-12-24', status: 'approved' },
      { entityType: 'STUDENT_LEAVE', schoolId: 'sch', studentId: 'c', fromDate: '2026-12-23', toDate: '2026-12-23', status: 'rejected' },
    ] });
    queryGSI = jest.fn<any>(async (_c: unknown, _i: string, pk: string, sk: string) => ({
      items: pk.endsWith('#STUDENT#d') && sk === 'SEC_ATTEND#2026-12-23#' ? [{ status: 'absent', note: 'at the dentist' }] : [{ status: 'absent' }],
    }));
    svc = Object.create(AttendanceService.prototype);
    svc.logger = { warn: jest.fn(), debug: jest.fn() };
    svc.studentNameCache = new Map();
    svc.dataScopeService = { resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school', schoolId: 'sch', role: 'Counselor' }) };
    svc.identityClient = {
      getTenantTimezone: jest.fn<any>().mockResolvedValue('UTC'),
      getAcademicYears: jest.fn<any>().mockResolvedValue([{ yearId: 'y1', startDate: '2026-04-01', endDate: '2027-03-31' }]),
    };
    svc.schoolCalendar = { range: jest.fn<any>().mockResolvedValue({ days: [...DAYS, '2026-12-16'].map((date) => ({ date, isInstructionalDay: true })) }) };
    svc.dynamoDBClient = {
      getClient: jest.fn<any>().mockResolvedValue({ send }),
      getTableName: () => 'table',
      queryGSI,
      batchGetItems: jest.fn<any>().mockResolvedValue([{ studentId: 'a', firstName: 'Ava', lastName: 'Park' }, { studentId: 'c', firstName: 'Cal', lastName: 'Ng' }]),
    };
    svc.yearMembers = jest.fn<any>().mockResolvedValue(new Map([['a', member()], ['b', member()], ['c', member()], ['d', member()]]));
    svc.schoolDayRecords = jest.fn<any>(async (_c: unknown, _s: string, dates: string[]) => {
      expect(dates).toEqual(DAYS);
      return { byStudent: group([
        rec('a', '2026-12-22', 'absent'), rec('a', '2026-12-23', 'absent'),
        rec('b', '2026-12-23', 'absent'),
        rec('c', '2026-12-23', 'absent'),
        rec('d', '2026-12-23', 'absent'),
      ]), partial: false };
    });
  });

  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as never;

  it('lists unexplained absences, leaving out approved leave and section notes', async () => {
    const out = await (svc as AttendanceService).getFollowUps('sch', 5, { limit: 50, offset: 0 }, ctx);
    expect(out).toMatchObject({ schoolId: 'sch', date: '2026-12-23', schoolDays: DAYS, total: 2, hasMore: false });
    expect(out.sources).toEqual({ absences: 'available', referrals: 'not_recorded', selfRequests: 'not_recorded' });
    expect(out.items.map((i) => [i.studentId, i.studentName, i.since, i.absentToday])).toEqual([
      ['a', 'Ava Park', '2026-12-22', true],
      ['c', 'Cal Ng', '2026-12-23', true],
    ]);
    expect(out.partial).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/dentist|isActive/);
    expect(attendanceFollowUpsResponseSchema.strict().safeParse(out).error?.issues).toBeUndefined();
  });

  it('is 404 FOLLOW_UPS_DISABLED and reads nothing while acadCounselorFollowUps is off', async () => {
    mockFlagsOff.add('acadCounselorFollowUps');
    const err = await (svc as AttendanceService).getFollowUps('sch', 5, { limit: 50, offset: 0 }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getResponse()).toMatchObject({ code: 'FOLLOW_UPS_DISABLED', meta: { flag: 'acadCounselorFollowUps' } });
    expect(svc.dataScopeService.resolveScope).not.toHaveBeenCalled();
    expect(svc.schoolDayRecords).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('is off for a role it would otherwise refuse too, so the switch answers first', async () => {
    mockFlagsOff.add('acadCounselorFollowUps');
    svc.dataScopeService.resolveScope.mockResolvedValue({ type: 'school', schoolId: 'sch', role: 'Teacher' });
    await expect((svc as AttendanceService).getFollowUps('sch', 5, { limit: 50, offset: 0 }, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('pages by offset', async () => {
    const out = await (svc as AttendanceService).getFollowUps('sch', 5, { limit: 1, offset: 0 }, ctx);
    expect(out.items).toHaveLength(1);
    expect(out).toMatchObject({ total: 2, hasMore: true });
    expect(out.lastEvaluatedKey).toBeDefined();
  });

  it('marks the answer partial when the leave read fails', async () => {
    send.mockRejectedValueOnce(new Error('throttled'));
    const out = await (svc as AttendanceService).getFollowUps('sch', 5, { limit: 50, offset: 0 }, ctx);
    expect(out.partial).toBe(true);
    expect(out.items.map((i) => i.studentId)).toContain('b');
    expect(attendanceFollowUpsResponseSchema.safeParse(out).error?.issues).toBeUndefined();
  });

  it.each(['Teacher', 'Staff', 'VicePrincipal', 'Nurse', 'Parent', 'Student', 'TenantAdmin'])('refuses %s', async (role) => {
    svc.dataScopeService.resolveScope.mockResolvedValue({ type: 'school', schoolId: 'sch', role });
    await expect((svc as AttendanceService).getFollowUps('sch', 5, { limit: 50, offset: 0 }, ctx)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows the principal', async () => {
    svc.dataScopeService.resolveScope.mockResolvedValue({ type: 'school', schoolId: 'sch', role: 'Principal' });
    await expect((svc as AttendanceService).getFollowUps('sch', 5, { limit: 50, offset: 0 }, ctx)).resolves.toMatchObject({ total: 2 });
  });

  it('is 503 when the school calendar cannot be read', async () => {
    svc.schoolCalendar.range.mockRejectedValue(new Error('down'));
    await expect((svc as AttendanceService).getFollowUps('sch', 5, { limit: 50, offset: 0 }, ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('caps the window at ten school days', async () => {
    svc.schoolDayRecords.mockImplementation(async (_c: unknown, _s: string, dates: string[]) => {
      expect(dates).toEqual([...DAYS, '2026-12-16'].sort());
      return { byStudent: new Map(), partial: false };
    });
    const out = await (svc as AttendanceService).getFollowUps('sch', 99, { limit: 50, offset: 0 }, ctx);
    expect(out.schoolDays).toHaveLength(6);
  });
});
