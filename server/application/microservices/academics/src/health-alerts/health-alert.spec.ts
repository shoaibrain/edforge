import { HealthAlertService } from './health-alert.service';
import { academicFlagOn } from '@app/common-utils';
import { requestedRoleContext } from '../common/role-context';

jest.mock('@app/common-utils', () => ({
  ...jest.requireActual('@app/common-utils'),
  academicFlagOn: jest.fn(),
}));

jest.mock('../common/role-context', () => ({
  ...jest.requireActual('../common/role-context'),
  requestedRoleContext: jest.fn(),
}));

const SCHOOL = 'school-1';

function student(studentId: string, extra: Record<string, unknown> = {}) {
  return { studentId, firstName: 'Student', lastName: studentId, primarySchoolId: SCHOOL, status: 'active', ...extra };
}

const nurseWritten = { text: 'Severe nut allergy', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'u-nurse', updatedByName: 'Nora Nurse' };

const students = [
  student('s-written', { healthAlert: nurseWritten, medicalInfo: { allergies: ['Latex'] } }),
  student('s-record', { medicalInfo: { allergies: ['Peanut', 'Egg'], conditions: ['Asthma'] } }),
  student('s-removed', { healthAlert: { ...nurseWritten, text: '' }, medicalInfo: { allergies: ['Dust'] } }),
  student('s-none'),
  student('s-left', { status: 'withdrawn', healthAlert: nurseWritten }),
  student('s-other-school', { primarySchoolId: 'school-2', healthAlert: nurseWritten }),
];

interface World {
  roles?: string[];
  readOnly?: boolean;
  globalRole?: string;
  sectionStudents?: string[];
  linked?: string[];
  routes?: Record<string, unknown>[];
  vehicles?: Record<string, unknown>[];
  riders?: Record<string, string[]>;
  wardenOf?: string[];
  stays?: Record<string, unknown>[];
  standIns?: Record<string, unknown>[];
  noStaffLink?: { failed: boolean };
  enrollments?: Record<string, unknown>[];
  yearEnd?: () => Promise<string | undefined>;
}

function setup(world: World = {}) {
  const commit = jest.fn().mockResolvedValue(undefined);
  const roles = world.roles ?? [];
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'table',
    getItem: jest.fn(async (_c, _t, key: string) => students.find((s) => key.endsWith(s.studentId))),
    query: jest.fn(async (_c, _t, prefix: string) => {
      if (prefix.startsWith('TRANSPORT_STANDIN#')) return { items: world.standIns ?? [] };
      if (prefix.startsWith('TRANSPORT_ROUTE#')) return { items: world.routes ?? [] };
      if (prefix.startsWith('TRANSPORT_VEHICLE#')) return { items: world.vehicles ?? [] };
      if (prefix.startsWith('TRANSPORT_RIDER#')) {
        const routeId = prefix.split('#')[2];
        return { items: (world.riders?.[routeId] ?? []).map((studentId) => ({ studentId })) };
      }
      return { items: world.stays ?? [] };
    }),
    queryGSI: jest.fn(async (_c, _i, _pk, sk: string) => ({ items: sk === 'ENROLLMENT#' ? (world.enrollments ?? []) : students.filter((s) => s.primarySchoolId === SCHOOL) })),
  };
  const identity = {
    getUserRole: jest.fn().mockResolvedValue(roles.length ? { role: roles[0], roles, staffId: world.noStaffLink ? undefined : 'staff-me', readOnly: world.readOnly } : null),
    getOwnStaffId: jest.fn().mockResolvedValue(world.noStaffLink ?? { staffId: 'staff-me', failed: false }),
    getStaffIfExists: jest.fn().mockResolvedValue({ firstName: 'Nora', lastSurname: 'Nurse' }),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'student', studentIds: world.linked ?? [] }),
    resolveTeachingScope: jest.fn().mockResolvedValue({ type: 'section', studentIds: world.sectionStudents ?? [] }),
    resolveLinkedScope: jest.fn().mockResolvedValue({ type: 'student', studentIds: world.linked ?? [] }),
  };
  const wardens = { wardenOf: jest.fn().mockResolvedValue(new Set(world.wardenOf ?? [])) };
  const service = new HealthAlertService(dynamo as never, identity as never, dataScope as never, wardens as never, { commit } as never, { getAcademicYearEndDate: jest.fn(world.yearEnd ?? (async () => '2099-03-31')) } as never);
  const context = { tenantId: 't1', userId: 'u-me', jwtToken: 'jwt', role: world.globalRole ?? 'TenantUser' } as never;
  return { service, context, commit, dynamo };
}

const ids = async (world: World, studentId?: string) => {
  const { service, context } = setup(world);
  return (await service.list(SCHOOL, context, studentId)).items.map((i) => i.studentId);
};

describe('health alerts: who reads them', () => {
  it.each(['Nurse', 'Principal', 'VicePrincipal'])('%s reads every alert at the school', async (role) => {
    expect(await ids({ roles: [role] })).toEqual(['s-record', 's-written']);
  });

  it('the tenant admin reads every alert', async () => {
    expect(await ids({ globalRole: 'TenantAdmin' })).toEqual(['s-record', 's-written']);
  });

  it('a teacher reads their own students only, also when asking for another by id', async () => {
    const world = { roles: ['Teacher'], sectionStudents: ['s-written'] };
    expect(await ids(world)).toEqual(['s-written']);
    expect(await ids(world, 's-record')).toEqual([]);
  });

  it.each([
    [false, 409, 'STAFF_LINK_MISSING'],
    [true, 503, 'STAFF_LINK_UNAVAILABLE'],
  ])('a teacher whose own students cannot be told gets no empty answer (lookup failed: %s)', async (failed, status, code) => {
    const world = { roles: ['Teacher'], noStaffLink: { failed } };
    await expect(ids(world)).rejects.toMatchObject({ status, response: { code } });
    await expect(ids(world, 's-written')).rejects.toMatchObject({ status, response: { code } });
  });

  it('a teacher with no staff link is not given their own child alone as the whole list, but reads that child by id', async () => {
    const world = { roles: ['Teacher', 'Parent'], linked: ['s-record'], noStaffLink: { failed: false } };
    await expect(ids(world)).rejects.toMatchObject({ response: { code: 'STAFF_LINK_MISSING' } });
    expect(await ids(world, 's-record')).toEqual(['s-record']);
  });

  it('a counselor who also teaches reads the students they teach', async () => {
    expect(await ids({ roles: ['Counselor', 'Teacher'], sectionStudents: ['s-written'] })).toEqual(['s-written']);
  });

  it.each(['driverStaffId', 'aideStaffId'])('bus crew (%s) read their own riders, from the route or its vehicle', async (field) => {
    const riders = { r1: ['s-written'], r2: ['s-record'], r3: ['s-removed'] };
    const routes = [{ routeId: 'r1', [field]: 'staff-me' }, { routeId: 'r2', vehicleId: 'v1' }, { routeId: 'r3', [field]: 'someone-else' }];
    expect(await ids({ roles: ['TransportCrew'], routes, vehicles: [{ vehicleId: 'v1', [field]: 'staff-me' }], riders })).toEqual(['s-record', 's-written']);
    expect(await ids({ roles: ['TransportCrew'], routes: [routes[2]], riders })).toEqual([]);
  });

  it('a stand-in driver reads that route\'s riders on the day only', async () => {
    const world = { roles: ['TransportCrew'], routes: [{ routeId: 'r1', driverStaffId: 'someone-else' }], riders: { r1: ['s-written'] } };
    const today = new Date().toISOString().slice(0, 10);
    expect(await ids({ ...world, standIns: [{ routeId: 'r1', date: today, driverStaffId: 'staff-me' }] })).toEqual(['s-written']);
    expect(await ids({ ...world, standIns: [{ routeId: 'r1', date: '2020-01-01', driverStaffId: 'staff-me' }] })).toEqual([]);
  });

  it('a warden reads the students staying in their residence now', async () => {
    const stays = [
      { studentId: 's-written', residenceId: 'h1', startDate: '2020-01-01' },
      { studentId: 's-record', residenceId: 'h2', startDate: '2020-01-01' },
      { studentId: 's-removed', residenceId: 'h1', startDate: '2020-01-01', endDate: '2020-02-01' },
      { studentId: 's-none', residenceId: 'h1', startDate: '2999-01-01' },
    ];
    students.push(student('s-gone-home', { healthAlert: nurseWritten }));
    stays.push({ studentId: 's-gone-home', residenceId: 'h1', startDate: '2020-01-01', endDate: '2020-02-01' });
    expect(await ids({ roles: ['Staff'], wardenOf: ['h1'], stays })).toEqual(['s-written']);
    students.pop();
  });

  it('a family reads their own child only', async () => {
    expect(await ids({ roles: ['Parent'], linked: ['s-record'] })).toEqual(['s-record']);
  });

  it('acting as a parent, a nurse gets their own child only', async () => {
    (requestedRoleContext as jest.Mock).mockReturnValueOnce('Parent');
    expect(await ids({ roles: ['Nurse'], linked: ['s-record'] })).toEqual(['s-record']);
  });

  it('a bus aide who is also a parent reads riders and their own child', async () => {
    const world = { roles: ['Parent', 'TransportCrew'], linked: ['s-record'], routes: [{ routeId: 'r1', aideStaffId: 'staff-me' }], riders: { r1: ['s-written'] } };
    expect(await ids(world)).toEqual(['s-record', 's-written']);
  });

  it.each(['Staff', 'Accountant', 'Counselor', 'TransportCrew'])('%s with no student in their care reads none', async (role) => {
    expect(await ids({ roles: [role] })).toEqual([]);
  });

  it('a view-only grant and a user with no role here read none', async () => {
    expect(await ids({ roles: ['Principal'], readOnly: true })).toEqual([]);
    expect(await ids({})).toEqual([]);
  });
});

describe('health alerts: a student enrolled here from another main school', () => {
  const enrolled = (extra: Record<string, unknown> = {}) => ({ studentId: 's-other-school', academicYearId: 'y1', status: 'active', entryDate: '2026-01-01', primarySchool: false, ...extra });
  const nurse = { roles: ['Nurse'] };
  const teacher = { roles: ['Teacher'], sectionStudents: ['s-other-school'] };

  it('the school-wide readers and the teacher who teaches them see the alert', async () => {
    expect(await ids({ ...nurse, enrollments: [enrolled()] })).toEqual(['s-other-school', 's-record', 's-written']);
    expect(await ids({ ...teacher, enrollments: [enrolled()] })).toEqual(['s-other-school']);
    expect(await ids({ ...nurse, enrollments: [enrolled()] }, 's-other-school')).toEqual(['s-other-school']);
  });

  it('a teacher who does not teach them does not', async () => {
    expect(await ids({ roles: ['Teacher'], sectionStudents: ['s-written'], enrollments: [enrolled()] })).toEqual(['s-written']);
  });

  it('of two enrolled from another school, a teacher sees only the one they teach', async () => {
    students.push(student('s-other-untaught', { primarySchoolId: 'school-2', healthAlert: nurseWritten }));
    const enrollments = [enrolled(), enrolled({ studentId: 's-other-untaught' })];
    expect(await ids({ ...teacher, enrollments })).toEqual(['s-other-school']);
    expect(await ids({ ...teacher, enrollments }, 's-other-untaught')).toEqual([]);
    expect(await ids({ ...nurse, enrollments })).toContain('s-other-untaught');
    students.pop();
  });

  it.each([
    ['withdrawn', { status: 'withdrawn' }],
    ['not started', { entryDate: '2099-01-01' }],
    ['left', { exitWithdrawDate: '2026-02-01' }],
  ])('not once the enrolment here is %s', async (_c, extra) => {
    expect(await ids({ ...teacher, enrollments: [enrolled(extra)] })).toEqual([]);
  });

  it('not after its school year ended; still when the year cannot be read', async () => {
    expect(await ids({ ...teacher, enrollments: [enrolled()], yearEnd: async () => '2026-03-31' })).toEqual([]);
    expect(await ids({ ...teacher, enrollments: [enrolled()], yearEnd: async () => { throw new Error('denied'); } })).toEqual(['s-other-school']);
  });
});

describe('health alerts: what is returned', () => {
  it('the written alert with who and when; the recorded allergies until then; nothing once removed; never conditions', async () => {
    const { service, context } = setup({ roles: ['Nurse'] });
    expect((await service.list(SCHOOL, context)).items).toEqual([
      { studentId: 's-record', studentName: 'Student s-record', alert: 'Allergy: Peanut, Egg', source: 'record' },
      { studentId: 's-written', studentName: 'Student s-written', alert: 'Severe nut allergy', source: 'nurse', updatedAt: nurseWritten.updatedAt, updatedByName: 'Nora Nurse' },
    ]);
  });
});

describe('health alerts: writing', () => {
  const dto = { schoolId: SCHOOL, alert: 'Carries an inhaler' };
  beforeEach(() => (academicFlagOn as jest.Mock).mockResolvedValue(true));

  it('the nurse writes; the earlier text is kept and the audit entry carries no text', async () => {
    const { service, context, commit } = setup({ roles: ['Nurse'] });
    const result = await service.set('s-written', dto, context);
    expect(result.items[0]).toMatchObject({ alert: 'Carries an inhaler', source: 'nurse', updatedByName: 'Nora Nurse' });
    const [, , items, events] = commit.mock.calls[0];
    expect(items[0].Update.ExpressionAttributeValues[':history']).toEqual([nurseWritten]);
    expect(events).toEqual([{ schoolId: SCHOOL, action: 'STUDENT_HEALTH_ALERT_SET', target: { type: 'Student', id: 's-written' } }]);
  });

  it('an empty text removes the alert and does not bring the recorded allergies back', async () => {
    const { service, context, commit } = setup({ roles: ['Nurse'] });
    expect(await service.set('s-record', { schoolId: SCHOOL, alert: '' }, context)).toEqual({ items: [] });
    expect(commit.mock.calls[0][3][0].action).toBe('STUDENT_HEALTH_ALERT_REMOVED');
  });

  it.each([['Principal'], ['Teacher'], ['Staff']])('%s cannot write', async (role) => {
    const { service, context, commit } = setup({ roles: [role] });
    await expect(service.set('s-record', dto, context)).rejects.toMatchObject({ response: { code: 'HEALTH_ALERT_NURSE_ONLY' } });
    expect(commit).not.toHaveBeenCalled();
  });

  it('a view-only nurse grant and the tenant admin without the nurse role cannot write', async () => {
    for (const world of [{ roles: ['Nurse'], readOnly: true }, { globalRole: 'TenantAdmin' }]) {
      const { service, context } = setup(world);
      await expect(service.set('s-record', dto, context)).rejects.toMatchObject({ response: { code: 'HEALTH_ALERT_NURSE_ONLY' } });
    }
  });

  it('refuses a save made from an older alert, and accepts one made from the current one', async () => {
    const { service, context, commit } = setup({ roles: ['Nurse'] });
    for (const [id, expectedUpdatedAt] of [['s-written', '2026-01-01T00:00:00.000Z'], ['s-written', null], ['s-record', nurseWritten.updatedAt]] as const) {
      await expect(service.set(id, { ...dto, expectedUpdatedAt }, context)).rejects.toMatchObject({ response: { code: 'HEALTH_ALERT_CHANGED' } });
    }
    expect(commit).not.toHaveBeenCalled();
    await service.set('s-written', { ...dto, expectedUpdatedAt: nurseWritten.updatedAt }, context);
    await service.set('s-record', { ...dto, expectedUpdatedAt: null }, context);
    await service.set('s-removed', { ...dto, expectedUpdatedAt: null }, context);
    expect(commit).toHaveBeenCalledTimes(3);
  });

  it('refuses a student of another school', async () => {
    const { service, context } = setup({ roles: ['Nurse'] });
    await expect(service.set('s-other-school', dto, context)).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
  });

  it('is refused while the school switch is off', async () => {
    (academicFlagOn as jest.Mock).mockResolvedValue(false);
    const { service, context } = setup({ roles: ['Nurse'] });
    await expect(service.set('s-record', dto, context)).rejects.toMatchObject({ response: { code: 'HEALTH_ALERT_DISABLED' } });
  });
});
