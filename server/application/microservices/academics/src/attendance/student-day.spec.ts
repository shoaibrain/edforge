import { AbsenceRegister } from '../messaging/absence-register';
import * as planChanges from '../transport/plan-changes.service';
import { StudentDayService, dayAttendance } from './student-day.service';

jest.mock('@app/common-utils', () => ({
  ...jest.requireActual('@app/common-utils'),
  academicFlagOn: jest.fn().mockResolvedValue(true),
}));

const DATE = '2026-12-04';
const ctx = { tenantId: 't', userId: 'parent', role: 'Parent', jwtToken: 'j' } as any;
const mark = (status: string, over: Record<string, unknown> = {}) => ({ studentId: 'c1', status, ...over });

describe('dayAttendance', () => {
  it('shows present or late at once, with the first check-in', () => {
    expect(dayAttendance([mark('present', { checkInTime: '09:00' }), mark('present', { checkInTime: '08:56' })], undefined, false))
      .toEqual({ status: 'present', checkInTime: '08:56' });
    expect(dayAttendance([mark('present'), mark('late')], undefined, false)).toEqual({ status: 'late' });
  });

  it('says nothing of an absence until the day is final, and nothing of an unmarked day', () => {
    expect(dayAttendance([mark('absent')], undefined, false)).toBeNull();
    expect(dayAttendance([mark('absent')], undefined, true)).toEqual({ status: 'absent' });
    expect(dayAttendance([], mark('excused'), true)).toEqual({ status: 'excused' });
    expect(dayAttendance([], undefined, true)).toBeNull();
  });
});

describe('StudentDayService', () => {
  const make = (scope: any, rows: Record<string, unknown> = {}) => {
    const db = {
      getClient: jest.fn().mockResolvedValue({ send: jest.fn().mockResolvedValue({ Items: [] }) }),
      getTableName: () => 'table',
      query: jest.fn().mockResolvedValue({ items: [] }),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      batchGetItems: jest.fn().mockResolvedValue([]),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key.split('#')[0]] ?? null),
    };
    const dataScope = { resolveScope: jest.fn().mockResolvedValue(scope) };
    const identity = {
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      checkPermission: jest.fn().mockResolvedValue({ allowed: true }),
    };
    const calendar = { schoolWeek: jest.fn().mockResolvedValue([0, 1, 2, 3, 4, 5]) };
    const policy = { resolveEffectivePolicy: jest.fn().mockResolvedValue({ effectiveMode: 'daily_presence' }) };
    const service = new StudentDayService(db as any, dataScope as any, identity as any, calendar as any, policy as any);
    return { service, db, identity };
  };
  const family = { type: 'student', schoolId: 's', studentIds: ['c1', 'c2'] };

  it('is left out for staff, reading nothing', async () => {
    const { service, db } = make({ type: 'school', schoolId: 's' });
    expect(await service.read('s', DATE, ctx)).toBeUndefined();
    expect(db.getClient).not.toHaveBeenCalled();
  });

  it('gives one entry per own child, with null where there is nothing', async () => {
    const { service } = make(family);
    expect(await service.read('s', DATE, ctx)).toEqual({
      date: DATE,
      items: [{ studentId: 'c1', attendance: null, bus: null }, { studentId: 'c2', attendance: null, bus: null }],
    });
  });

  it('is left out without permission to view attendance, reading nothing', async () => {
    const { service, db, identity } = make(family);
    identity.checkPermission.mockResolvedValue({ allowed: false });
    expect(await service.read('s', DATE, ctx)).toBeUndefined();
    expect(db.getClient).not.toHaveBeenCalled();
  });

  it('shows the school-day row of this school only', async () => {
    const one = { type: 'student', schoolId: 's', studentIds: ['c1'] };
    const readWith = async (schoolId: string) => {
      const { service, db } = make(one);
      db.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key.startsWith('STUDENT') ? null : ({ studentId: 'c1', schoolId, status: 'present' } as never)));
      return (await service.read('s', DATE, ctx))!.items![0].attendance;
    };
    expect(await readWith('s')).toEqual({ status: 'present' });
    expect(await readWith('other-school')).toBeNull();
  });

  it('keeps one child’s classroom mark from a sibling', async () => {
    const dayFor = jest.spyOn(AbsenceRegister.prototype, 'dayFor').mockResolvedValue({ final: new Set(), marks: [mark('present') as never] });
    const { service } = make(family);
    expect((await service.read('s', DATE, ctx))!.items!.map((i) => i.attendance)).toEqual([{ status: 'present' }, null]);
    dayFor.mockRestore();
  });

  it('gives a rider the bus and the planned stop times, and nothing to a restricted guardian', async () => {
    const rows = {
      STUDENT: { guardians: [] },
      TRANSPORT_ASSIGN: { routeId: 'r', pickupStopId: 'a', dropStopId: 'b', startsOn: '2026-01-01' },
      TRANSPORT_ROUTE: { routeId: 'r', name: 'North', vehicleId: 'v', stops: [{ stopId: 'a', name: 'Oak', pickupTime: '08:10', dropTime: '16:20' }, { stopId: 'b', name: 'Cedar', dropTime: '16:41' }] },
      TRANSPORT_VEHICLE: { label: 'Bus 2' },
    };
    const one = { type: 'student', schoolId: 's', studentIds: ['c1'] };
    expect((await make(one, rows).service.read('s', DATE, ctx))!.items![0].bus).toEqual({
      routeName: 'North', busLabel: 'Bus 2', pickupStopName: 'Oak', plannedPickupTime: '08:10',
      dropStopName: 'Cedar', plannedDropTime: '16:41', toSchool: null, fromSchool: null,
    });
    const restricted = make(one, { ...rows, STUDENT: { guardians: [{ userId: 'parent', contactRestricted: true }] } });
    expect((await restricted.service.read('s', DATE, ctx))!.items![0].bus).toBeNull();
  });

  it('leaves out the stop of a trip the family said the child will not ride', async () => {
    const away = jest.spyOn(planChanges, 'notRidingForStudent').mockResolvedValue([{ changeId: 'x', direction: 'from_school', date: DATE } as any]);
    const { service } = make({ type: 'student', schoolId: 's', studentIds: ['c1'] }, {
      STUDENT: {},
      TRANSPORT_ASSIGN: { routeId: 'r', pickupStopId: 'a', dropStopId: 'a', startsOn: '2026-01-01' },
      TRANSPORT_ROUTE: { routeId: 'r', name: 'North', stops: [{ stopId: 'a', name: 'Oak' }] },
    });
    const bus = (await service.read('s', DATE, ctx))!.items![0].bus!;
    expect(bus.pickupStopName).toBe('Oak');
    expect(bus).not.toHaveProperty('dropStopName');
    away.mockRestore();
  });

  it('keeps today\'s ride times after the trip has ended', async () => {
    jest.useFakeTimers().setSystemTime(new Date(`${DATE}T06:00:00Z`));
    const { service, db } = make({ type: 'student', schoolId: 's', studentIds: ['c1'] }, {
      STUDENT: {},
      TRANSPORT_ASSIGN: { routeId: 'r', pickupStopId: 'a', dropStopId: 'a', startsOn: '2026-01-01', directions: ['to_school'] },
      TRANSPORT_ROUTE: { routeId: 'r', name: 'North', stops: [] },
      TRANSPORT_RIDE: { boardedAt: `${DATE}T02:30:00Z`, droppedAt: `${DATE}T03:11:00Z` },
    });
    db.getClient.mockResolvedValue({ send: jest.fn().mockResolvedValue({ Items: [{ tripId: 'trip', startedAt: `${DATE}T02:15:00Z` }] }) });
    expect((await service.read('s', DATE, ctx))!.items![0].bus).toEqual({
      routeName: 'North', toSchool: { boardedAt: `${DATE}T02:30:00Z`, droppedAt: `${DATE}T03:11:00Z` }, fromSchool: null,
    });
    jest.useRealTimers();
  });

  it('is null when the day cannot be read', async () => {
    const { service, db } = make(family);
    db.batchGetItems.mockRejectedValue(new Error('down'));
    expect(await service.read('s', DATE, ctx)).toEqual({ date: DATE, items: null });
  });
});
