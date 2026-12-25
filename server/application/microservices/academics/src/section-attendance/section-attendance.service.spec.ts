/**
 * Classroom-UX Sprint 1 (1.2–1.4) — bulk section-attendance reason persistence.
 *
 * Regression fence for the confirmed bug: the bulk path dropped the attendance
 * reason and derived Ed-Fi descriptors from `notes` instead of the reason. These
 * tests pin that the create, update, and reason-only paths persist `reason` and
 * derive the descriptors from it.
 *
 * Built by direct construction + spies on the private helpers (validateInstructionalDay,
 * loadSection, resolveStudentNames, recordAttendanceTaken) so the unit under
 * test is the bulk loop itself, not the surrounding I/O.
 */

import { SectionAttendanceService } from './section-attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const STUDENT_ID = '11111111-1111-1111-1111-111111111111';
const YEAR_ID = '44444444-4444-4444-4444-444444444444';

const context = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;

const baseDto = {
  sectionId: '22222222-2222-2222-2222-222222222222',
  date: '2026-06-05',
  schoolId: '33333333-3333-3333-3333-333333333333',
  records: [
    { studentId: STUDENT_ID, studentName: 'Test Student', status: 'absent', excuseReason: 'medical' },
  ],
};

describe('SectionAttendanceService — bulk reason persistence (Sprint 1)', () => {
  let service: SectionAttendanceService;
  let mockDynamoDBClient: any;
  let mockIdentity: any;

  beforeEach(() => {
    mockDynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([]),
      getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('SECTION#') ? { courseId: 'course-1', courseName: 'Math 101' } : null)),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
      queryGSI: jest.fn().mockResolvedValue({
        items: [{ studentId: STUDENT_ID, isActive: true, enrolledAt: '2026-04-14T00:00:00Z' }], hasMore: false,
      }),
    };
    const mockEvents: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
    const mockDataScope: any = {
      resolveScope: jest.fn().mockResolvedValue({}),
      isStudentInScope: jest.fn().mockReturnValue(true),
      checkSectionWrite: jest.fn().mockResolvedValue(undefined),
      checkStudentInScope: jest.fn().mockResolvedValue(true),
    };
    const mockDerivation: any = { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined) };

    mockIdentity = {
      getAcademicYear: jest.fn().mockResolvedValue({ yearId: YEAR_ID, startDate: '2026-04-14', endDate: '2027-04-13' }),
    };
    service = new SectionAttendanceService(
      mockDynamoDBClient,
      mockEvents,
      mockIdentity,
      mockDataScope,
      mockDerivation,
      new AcademicAuditService(mockDynamoDBClient),
    );

    // Neutralize the surrounding I/O so the bulk loop is the unit under test.
    jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'loadSection').mockResolvedValue({ courseId: 'course-1', courseName: 'Math 101', academicYearId: YEAR_ID });
    jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  });

  it('1.2 create: persists reason and echoes the reason (not notes) in the Ed-Fi descriptors', async () => {
    mockDynamoDBClient.batchGetItems.mockResolvedValue([]); // no existing → create

    await service.recordBulkSectionAttendance(baseDto as any, context);

    expect(mockDynamoDBClient.putItem).toHaveBeenCalledTimes(1);
    const entity = mockDynamoDBClient.putItem.mock.calls[0][1];
    expect(entity.reason).toBe('medical');
    // absent stays unexcused with a reason; the reason is echoed.
    expect(entity.attendanceEventCategory).toBe('Unexcused Absence');
    expect(entity.attendanceEventReason).toBe('medical');
  });

  it('1.2 create: falls back to excuseType when excuseReason is absent', async () => {
    mockDynamoDBClient.batchGetItems.mockResolvedValue([]);
    const dto = { ...baseDto, records: [{ studentId: STUDENT_ID, status: 'absent', excuseType: 'family_emergency' }] };

    await service.recordBulkSectionAttendance(dto as any, context);

    expect(mockDynamoDBClient.putItem.mock.calls[0][1].reason).toBe('family_emergency');
  });

  it('1.4 lost create: a different mark saved first is refused, not written over', async () => {
    mockDynamoDBClient.batchGetItems.mockResolvedValue([]); // create path
    mockDynamoDBClient.putItem.mockImplementation(async () => {
      const err: any = new Error('conditional failed');
      err.name = 'ConditionalCheckFailedException';
      throw err;
    });
    mockDynamoDBClient.getItem.mockResolvedValue({ studentId: STUDENT_ID, status: 'present', version: 1 });

    const res = await service.recordBulkSectionAttendance(baseDto as any, context);

    expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(res.errors).toEqual([{ studentId: STUDENT_ID, error: 'ATTENDANCE_VERSION_CONFLICT' }]);
  });

  it('treats a blank excuseReason as absent and falls back to excuseType', async () => {
    mockDynamoDBClient.batchGetItems.mockResolvedValue([]);
    const dto = { ...baseDto, records: [{ studentId: STUDENT_ID, status: 'absent', excuseReason: '   ', excuseType: 'weather' }] };

    await service.recordBulkSectionAttendance(dto as any, context);

    expect(mockDynamoDBClient.putItem.mock.calls[0][1].reason).toBe('weather');
  });

  it('1.3 update: writes reason = :reason and derives descriptors from the reason', async () => {
    mockDynamoDBClient.batchGetItems.mockResolvedValue([
      { studentId: STUDENT_ID, status: 'present', note: null, checkInTime: null, reason: null },
    ]);

    await service.recordBulkSectionAttendance(baseDto as any, context);

    expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
    const call = mockDynamoDBClient.updateItem.mock.calls[0];
    const updateExpr = call[3] as string;
    const values = call[4] as Record<string, any>;
    expect(updateExpr).toContain('reason = :reason');
    expect(values[':reason']).toBe('medical');
    expect(values[':aec']).toBe('Unexcused Absence');
    expect(values[':aer']).toBe('medical');
  });

  it('1.3 update: a reason-only change is NOT a no-op (counts as an update)', async () => {
    // status/note/checkInTime identical; only the reason differs.
    mockDynamoDBClient.batchGetItems.mockResolvedValue([
      { studentId: STUDENT_ID, status: 'absent', note: null, checkInTime: null, reason: null },
    ]);

    await service.recordBulkSectionAttendance(baseDto as any, context);

    expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
  });

  it('1.3 no-op: identical status/note/checkInTime/reason skips the write', async () => {
    mockDynamoDBClient.batchGetItems.mockResolvedValue([
      { studentId: STUDENT_ID, status: 'absent', note: null, checkInTime: null, reason: 'medical' },
    ]);

    await service.recordBulkSectionAttendance(baseDto as any, context);

    expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
  });
});

describe('SectionAttendanceService — academic year from the section (#1668)', () => {
  const OTHER_YEAR = '55555555-5555-5555-5555-555555555555';
  let service: SectionAttendanceService;
  let db: any;
  let identity: any;
  let derive: jest.Mock;

  beforeEach(() => {
    db = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([]),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
      queryGSI: jest.fn().mockResolvedValue({
        items: [{ studentId: STUDENT_ID, isActive: true, enrolledAt: '2026-04-14T00:00:00Z' }], hasMore: false,
      }),
      getItem: jest.fn().mockResolvedValue({ courseId: 'course-1', courseName: 'Math 101', academicYearId: YEAR_ID }),
    };
    identity = {
      getAcademicYear: jest.fn().mockResolvedValue({ yearId: YEAR_ID, startDate: '2026-04-14', endDate: '2027-04-13' }),
    };
    derive = jest.fn().mockResolvedValue(undefined);
    const events: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
    const scope: any = {
      resolveScope: jest.fn().mockResolvedValue({}),
      isStudentInScope: jest.fn().mockReturnValue(true),
      checkSectionWrite: jest.fn().mockResolvedValue(undefined),
    };
    service = new SectionAttendanceService(db, events, identity, scope, { deriveSchoolAttendance: derive } as any, new AcademicAuditService(db));
    jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  });

  const expectNoSideEffects = () => {
    expect(db.putItem).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
    expect(derive).not.toHaveBeenCalled();
    expect((service as any).refreshTaken).not.toHaveBeenCalled();
  };

  it('bulk: stamps the section year when the client sends none (no empty year)', async () => {
    await service.recordBulkSectionAttendance(baseDto as any, context);
    expect(db.putItem.mock.calls[0][1].academicYearId).toBe(YEAR_ID);
  });

  it('single: stamps the section year when the client sends none', async () => {
    db.getItem.mockImplementation(async (_c: any, _t: any, key: string) =>
      key.startsWith('SEC_ATTEND#') ? null : { courseId: 'course-1', courseName: 'Math 101', academicYearId: YEAR_ID });
    await service.recordSectionAttendance({ ...baseDto, studentId: STUDENT_ID, status: 'present' } as any, context);
    expect(db.putItem.mock.calls[0][1].academicYearId).toBe(YEAR_ID);
  });

  it('a backdated correction keeps the section year after the school moved to a new current year', async () => {
    await service.recordBulkSectionAttendance({ ...baseDto, date: '2027-01-10' } as any, context);
    expect(identity.getAcademicYear).toHaveBeenCalledWith(baseDto.schoolId, YEAR_ID, context);
    expect(db.putItem.mock.calls[0][1].academicYearId).toBe(YEAR_ID);
  });

  it('refuses a client year that disagrees with the section, with no side effects', async () => {
    await expect(service.recordBulkSectionAttendance({ ...baseDto, academicYearId: OTHER_YEAR } as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_YEAR_MISMATCH' } });
    expectNoSideEffects();
  });

  it('refuses a date outside the section year, with no side effects', async () => {
    await expect(service.recordBulkSectionAttendance({ ...baseDto, date: '2027-04-14' } as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_DATE_OUTSIDE_YEAR' } });
    await expect(service.recordBulkSectionAttendance({ ...baseDto, date: '2026-04-13' } as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_DATE_OUTSIDE_YEAR' } });
    expectNoSideEffects();
  });

  it('refuses when the section year no longer exists', async () => {
    identity.getAcademicYear.mockResolvedValue(null);
    await expect(service.recordBulkSectionAttendance(baseDto as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_YEAR_NOT_FOUND' } });
    expectNoSideEffects();
  });

  it('an identity outage skips only the span check and still stamps the section year', async () => {
    identity.getAcademicYear.mockRejectedValue(new Error('identity down'));
    await service.recordBulkSectionAttendance(baseDto as any, context);
    expect(db.putItem.mock.calls[0][1].academicYearId).toBe(YEAR_ID);
  });

  it('an update backfills a row saved with an empty year', async () => {
    db.batchGetItems.mockResolvedValue([{ studentId: STUDENT_ID, status: 'present', academicYearId: '' }]);
    await service.recordBulkSectionAttendance(baseDto as any, context);
    expect(db.updateItem.mock.calls[0][3]).toContain('academicYearId = :year');
    expect(db.updateItem.mock.calls[0][4][':year']).toBe(YEAR_ID);
  });

  it('an update leaves a row that already has a year alone', async () => {
    db.batchGetItems.mockResolvedValue([{ studentId: STUDENT_ID, status: 'present', academicYearId: OTHER_YEAR }]);
    await service.recordBulkSectionAttendance(baseDto as any, context);
    expect(db.updateItem.mock.calls[0][3]).not.toContain('academicYearId');
  });
});

describe('SectionAttendanceService — only students on the roster that day (#1665)', () => {
  const LATER = '22222222-0000-4000-8000-000000000009';
  let service: SectionAttendanceService;
  let db: any;

  beforeEach(() => {
    db = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([]),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('SECTION#') ? { courseId: 'course-1', courseName: 'Math 101' } : null)),
      queryGSI: jest.fn().mockResolvedValue({
        items: [
          { studentId: STUDENT_ID, isActive: false, enrolledAt: '2026-04-14T00:00:00Z', endDate: '2026-06-30', dropReason: 'withdrawn' },
          { studentId: LATER, isActive: true, enrolledAt: '2026-06-10T00:00:00Z' },
        ],
        hasMore: false,
      }),
    };
    const events: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({}), isStudentInScope: jest.fn().mockReturnValue(true), checkSectionWrite: jest.fn().mockResolvedValue(undefined) };
    service = new SectionAttendanceService(db, events, {} as any, scope, { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined) } as any, new AcademicAuditService(db));
    jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  });

  it('a backdated roll accepts a student withdrawn later but still in the classroom that day', async () => {
    await service.recordBulkSectionAttendance({ ...baseDto, date: '2026-06-05' } as any, context);
    expect(db.putItem).toHaveBeenCalledTimes(1);
  });

  it('saves the others and names a student who joined after the date', async () => {
    const dto = { ...baseDto, date: '2026-06-05', records: [...baseDto.records, { studentId: LATER, status: 'absent' }] };
    const res = await service.recordBulkSectionAttendance(dto as any, context);
    expect(res).toMatchObject({ success: false, recordsCreated: 1, errors: [{ studentId: LATER, error: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' }] });
    expect(db.putItem).toHaveBeenCalledTimes(1);
    // Without a per-row answer the web app resends the whole roll until it saves.
    expect((res as any).outcomes).toEqual([
      { studentId: baseDto.records[0].studentId, result: 'created', version: 1 },
      { studentId: LATER, result: 'refused', code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' },
    ]);
  });

  it('a row that could not be written is answered as failed, so it alone is sent again', async () => {
    db.putItem.mockRejectedValueOnce(new Error('throttled'));
    const dto = { ...baseDto, date: '2026-06-05', records: [...baseDto.records, { studentId: LATER, status: 'absent' }] };
    const res = await service.recordBulkSectionAttendance(dto as any, context);
    expect((res as any).outcomes.map((o: any) => o.result)).toEqual(['failed', 'refused']);
  });

  it('refuses a save where nobody sent was in the classroom that day, with no write', async () => {
    const dto = { ...baseDto, date: '2026-06-05', records: [{ studentId: LATER, status: 'present' }] };
    await expect(service.recordBulkSectionAttendance(dto as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER', meta: { studentIds: [LATER] } } });
    expect(db.putItem).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('refuses a student whose classroom stay ended before the date', async () => {
    await expect(service.recordBulkSectionAttendance({ ...baseDto, date: '2026-07-01' } as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' } });
  });

  it('the single-record write applies the same rule', async () => {
    await expect(service.recordSectionAttendance({ ...baseDto, studentId: LATER, status: 'present' } as any, context))
      .rejects.toMatchObject({ response: { code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' } });
    expect(db.putItem).not.toHaveBeenCalled();
  });
});

describe('SectionAttendanceService — only live classrooms take a roll call (#1721)', () => {
  const { assertSectionTakesAttendance } = jest.requireActual('./section-attendance.service');
  it('refuses a missing classroom with 404 and a deleted one with 409; a legacy courseless homeroom still takes its roll call', () => {
    expect(() => assertSectionTakesAttendance(null, 's1')).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'SECTION_NOT_FOUND' }) }));
    expect(() => assertSectionTakesAttendance({ sectionId: 's1' }, 's1')).not.toThrow();
    expect(() => assertSectionTakesAttendance({ sectionId: 's1', courseId: 'c', isActive: false }, 's1')).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'SECTION_DELETED' }) }));
    expect(() => assertSectionTakesAttendance({ sectionId: 's1', courseId: 'c', isActive: true }, 's1')).not.toThrow();
  });
});

describe('SectionAttendanceService — a roll call saved over a newer mark, day state off', () => {
  const OTHER = '22222222-0000-4000-8000-000000000009';
  let service: SectionAttendanceService;
  let db: any;
  const stored = (over: Record<string, unknown> = {}) => ({ studentId: STUDENT_ID, status: 'present', version: 2, ...over });
  const save = (expectedVersion: number | undefined, extra: unknown[] = []) => service.recordBulkSectionAttendance(
    { ...baseDto, records: [{ ...baseDto.records[0], expectedVersion }, ...extra] } as any, context);
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { versionCheck: 'on' } }); };

  beforeEach(() => {
    db = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([stored()]),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn().mockResolvedValue(null),
      queryGSI: jest.fn().mockResolvedValue({
        items: [STUDENT_ID, OTHER].map((studentId) => ({ studentId, isActive: true, enrolledAt: '2026-04-14T00:00:00Z' })), hasMore: false,
      }),
    };
    const events: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({}), isStudentInScope: jest.fn().mockReturnValue(true), checkSectionWrite: jest.fn().mockResolvedValue(undefined) };
    service = new SectionAttendanceService(db, events, {} as any, scope, { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined) } as any, new AcademicAuditService(db));
    jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'loadSection').mockResolvedValue({ academicYearId: YEAR_ID });
    jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it.each([0, 1])('keeps the newer mark when the page read version %i, and saves the other rows', async (read) => {
    on();
    const res = await save(read, [{ studentId: OTHER, status: 'absent', expectedVersion: 0 }]);
    expect(db.updateItem).not.toHaveBeenCalled();
    expect(db.putItem).toHaveBeenCalledTimes(1);
    expect(res.errors).toEqual([{ studentId: STUDENT_ID, error: 'ATTENDANCE_VERSION_CONFLICT' }]);
    expect((res as any).outcomes).toEqual([
      { studentId: STUDENT_ID, result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion: 2 },
      { studentId: OTHER, result: 'created', version: 1 },
    ]);
  });

  it('writes on the version read, conditioned on it', async () => {
    on();
    const res = await save(2);
    expect(res.errors ?? []).toEqual([]);
    expect(db.updateItem.mock.calls[0][5]).toBe('#version = :expectedVersion');
    expect(db.updateItem.mock.calls[0][4]).toMatchObject({ ':expectedVersion': 2 });
  });

  it('answers a write that lost the race as a conflict', async () => {
    on();
    db.updateItem.mockRejectedValue(Object.assign(new Error('lost'), { name: 'ConditionalCheckFailedException' }));
    db.getItem.mockResolvedValue(stored({ version: 3 }));
    const res = await save(2);
    expect((res as any).outcomes).toEqual([{ studentId: STUDENT_ID, result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion: 3 }]);
  });

  it('does not put back a mark that was cleared since it was read', async () => {
    on();
    db.batchGetItems.mockResolvedValue([]);
    const res = await save(2);
    expect(db.putItem).not.toHaveBeenCalled();
    expect(res.errors).toEqual([{ studentId: STUDENT_ID, error: 'ATTENDANCE_VERSION_CONFLICT' }]);
  });

  it('counts a row that already says the same as saved, however old the version', async () => {
    on();
    db.batchGetItems.mockResolvedValue([stored({ status: 'absent', reason: 'medical' })]);
    const res = await save(0);
    expect(res.errors ?? []).toEqual([]);
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it.each([
    ['the page sends no version', true, undefined],
    ['versionCheck is off', false, 1],
  ])('is conditioned on the version the server read when %s', async (_name, checked, expectedVersion) => {
    if (checked) on();
    await save(expectedVersion as number | undefined);
    expect(db.updateItem.mock.calls[0][5]).toBe('#version = :expectedVersion');
    expect(db.updateItem.mock.calls[0][4]).toMatchObject({ ':expectedVersion': 2 });
  });
});

describe('SectionAttendanceService — version check, batch miss and counts', () => {
  const OTHER = '22222222-0000-4000-8000-000000000009';
  const row = { studentId: STUDENT_ID, status: 'present', version: 2 };
  let db: any;
  let published: jest.Mock;
  let service: SectionAttendanceService;

  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { versionCheck: 'on' } });
    db = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([]),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn().mockResolvedValue(row),
      queryGSI: jest.fn().mockResolvedValue({ items: [STUDENT_ID, OTHER].map((studentId) => ({ studentId, isActive: true, enrolledAt: '2026-04-14T00:00:00Z' })), hasMore: false }),
    };
    published = jest.fn().mockResolvedValue(undefined);
    const events: any = new Proxy({}, { get: (_t, p) => (p === 'publishBulkSectionAttendanceRecorded' ? published : jest.fn().mockResolvedValue(undefined)) });
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({}), isStudentInScope: jest.fn().mockReturnValue(true), checkSectionWrite: jest.fn().mockResolvedValue(undefined) };
    service = new SectionAttendanceService(db, events, {} as any, scope, { deriveSchoolAttendance: jest.fn().mockResolvedValue(undefined) } as any, new AcademicAuditService(db));
    jest.spyOn(service as any, 'validateInstructionalDay').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'loadSection').mockResolvedValue({ academicYearId: YEAR_ID });
    jest.spyOn(service as any, 'resolveStudentNames').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'refreshTaken').mockResolvedValue(undefined);
  });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('updates a row the batch read missed, after reading it again', async () => {
    const res = await service.recordBulkSectionAttendance({ ...baseDto, records: [{ ...baseDto.records[0], expectedVersion: 2 }] } as any, context);
    expect(db.putItem).not.toHaveBeenCalled();
    expect(res).toMatchObject({ recordsUpdated: 1 });
  });

  it('leaves a refused row out of the published counts', async () => {
    db.batchGetItems.mockResolvedValue([row]);
    await service.recordBulkSectionAttendance(
      { ...baseDto, records: [{ ...baseDto.records[0], expectedVersion: 1 }, { studentId: OTHER, status: 'present', expectedVersion: 0 }] } as any, context);
    expect(published.mock.calls[0].slice(4)).toEqual([1, 1, 0]);
  });
});
