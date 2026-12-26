/**
 * ACAD-QA-1 — every writer of a StudentSchoolAssociation row uses one token:
 * the exits (withdraw, transfer, no-show, year-end graduation) condition on
 * the status and the version read and bump the version; an edit conditions
 * on the version; a new association on the key. An exit's cascade ends the
 * student's section associations at the school as a drop does.
 */
import { ConflictException, Logger } from '@nestjs/common';
import { EnrollmentService } from './enrollment.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const YEAR = 'year-1';
const STUDENT = 'student-1';
const KEY = EntityKeyBuilder.enrollment(SCHOOL, YEAR, STUDENT);
const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const EXIT_CONDITION = '#status = :current AND #version = :expectedVersion';
const BUMP = '#version = if_not_exists(#version, :zero) + :inc';

function harness(enrollment: Record<string, unknown> = { version: 7 }) {
  const row = { tenantId: TENANT, entityKey: KEY, enrollmentId: 'e-1', studentId: STUDENT, schoolId: SCHOOL, academicYearId: YEAR, status: 'enrolled', gradeLevel: '5', entryDate: '2026-04-14', ...enrollment };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-academics-basic',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === KEY ? row : key.startsWith('STUDENT#') ? { studentId: STUDENT, status: 'active', primarySchoolId: SCHOOL } : null)),
    updateItem: jest.fn().mockResolvedValue({}),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isStudentInScope: jest.fn().mockReturnValue(true) };
  const events = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue(null), getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }]) };
  const service = new EnrollmentService(ddb as any, identity as any, dataScope as any, events as any, {} as any, new AcademicAuditService(ddb as any));
  service.financeWebhooks = { send: jest.fn() } as never;
  return { service, ddb, row };
}

const associationUpdate = (ddb: ReturnType<typeof harness>['ddb']) => ddb.transactWrite.mock.calls[0][1][0].Update;
const conditionFailed = () => Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });

describe('one exit transition for every exit path (ACAD-QA-1)', () => {
  it.each([
    ['withdraw', (s: EnrollmentService) => s.withdrawStudent(SCHOOL, YEAR, STUDENT, { withdrawalDate: '2026-09-01', reason: 'Moved' } as any, ctx), 'withdrawn'],
    ['transfer', (s: EnrollmentService) => s.transferStudent(SCHOOL, YEAR, STUDENT, { newSchoolId: 'school-2', effectiveDate: '2026-09-01', reason: 'Moved' } as any, ctx), 'transferred'],
    ['no-show', (s: EnrollmentService) => s.markNoShow(SCHOOL, YEAR, STUDENT, ctx), 'withdrawn'],
  ])('%s: the status and the version read, bumped, read consistently', async (_name, exit, status) => {
    const { service, ddb } = harness();
    await exit(service);
    const update = associationUpdate(ddb);
    expect(update.Key).toEqual({ tenantId: TENANT, entityKey: KEY });
    expect(update.ConditionExpression).toBe(EXIT_CONDITION);
    expect(update.UpdateExpression).toContain(BUMP);
    expect(update.ExpressionAttributeValues).toMatchObject({ ':status': status, ':current': 'enrolled', ':expectedVersion': 7 });
    expect(ddb.getItem).toHaveBeenCalledWith(expect.anything(), TENANT, KEY, true);
  });

  it('a row written before it carried a version is guarded by its absence', async () => {
    const { service, ddb } = harness({ version: undefined });
    await service.markNoShow(SCHOOL, YEAR, STUDENT, ctx);
    expect(associationUpdate(ddb).ConditionExpression).toBe('#status = :current AND attribute_not_exists(#version)');
    expect(associationUpdate(ddb).ExpressionAttributeValues).not.toHaveProperty(':expectedVersion');
  });

  it('a lost race on the no-show is 409 ENROLLMENT_CHANGED', async () => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] }));
    const err = await service.markNoShow(SCHOOL, YEAR, STUDENT, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'ENROLLMENT_CHANGED' });
  });

  it('the year-end graduation writes the same transition, keeping its stored values', async () => {
    const { service, ddb, row } = harness();
    ddb.queryGSI.mockResolvedValueOnce({ items: [row] });
    await expect(service.closeAcademicYearEnrollments(SCHOOL, YEAR, '2027-03-31', ctx)).resolves.toEqual({ closed: 1, alreadyClosed: 0, errors: 0 });
    const [, , key, expression, values, condition] = ddb.updateItem.mock.calls[0];
    expect(key).toBe(KEY);
    expect(condition).toBe(EXIT_CONDITION);
    expect(expression).toContain(BUMP);
    expect(expression).not.toContain('withdrawalDate');
    expect(values).toMatchObject({ ':status': 'graduated', ':exitWithdrawTypeDescriptor': 'End of school year', ':endDate': '2027-03-31', ':expectedVersion': 7 });
  });
});

describe('the year-end close counts the associations it closes without a promotion decision (promote, then close)', () => {
  it.each([[undefined, 1], ['promoted', 0]] as const)('decision %s: %i logged as undecided, and the close still runs', async (promotionDecision, undecided) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const { service, ddb, row } = harness({ version: 7, ...(promotionDecision && { promotionDecision }) });
    ddb.queryGSI.mockResolvedValueOnce({ items: [row] });
    await expect(service.closeAcademicYearEnrollments(SCHOOL, YEAR, '2027-03-31', ctx)).resolves.toEqual({ closed: 1, alreadyClosed: 0, errors: 0 });
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('no promotion decision'));
    expect(lines).toEqual(undecided ? ['Year-end closure: 1 of 1 closed associations had no promotion decision'] : []);
    warn.mockRestore();
  });
});

describe('the other writers of the association use the same token (ACAD-QA-1)', () => {
  it('an edit conditions on the version read and bumps it; a lost race is 409 ENROLLMENT_CHANGED', async () => {
    const { service, ddb } = harness();
    await service.updateEnrollment(SCHOOL, YEAR, STUDENT, { gradeLevel: '6' } as any, ctx);
    const [, , key, expression, values, condition] = ddb.updateItem.mock.calls[0];
    expect(key).toBe(KEY);
    expect(condition).toBe('(attribute_exists(entityKey)) AND #version = :expectedVersion');
    expect(expression).toContain(BUMP);
    expect(values).toMatchObject({ ':gradeLevel': '6', ':expectedVersion': 7 });

    ddb.updateItem.mockRejectedValueOnce(conditionFailed());
    const err = await service.updateEnrollment(SCHOOL, YEAR, STUDENT, { gradeLevel: '6' } as any, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'ENROLLMENT_CHANGED' });
  });

  const memberships = [
    { entityKey: 'SEC_ENROLL#school-1#sec-a#student-1', schoolId: SCHOOL, sectionId: 'sec-a', enrolledAt: '2026-04-20T00:00:00Z' },
    { entityKey: 'SEC_ENROLL#school-1#sec-b#student-1', schoolId: SCHOOL, sectionId: 'sec-b', enrolledAt: '2026-09-05T00:00:00Z', beginDate: '2026-09-05' },
  ];
  const cancelled = (...codes: string[]) => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) });
  const sectionEnds = (ddb: ReturnType<typeof harness>['ddb']) => ddb.transactWrite.mock.calls.map((c: any[]) => c[1]).filter((items: any[]) => items[0].Update?.Key.entityKey.startsWith('SEC_ENROLL#'));

  it('the cascade ends each still-active section association at the school as a drop does: endDate, counter, audit row', async () => {
    const { service, ddb } = harness();
    ddb.queryGSI.mockResolvedValueOnce({ items: memberships });
    await service.withdrawStudent(SCHOOL, YEAR, STUDENT, { withdrawalDate: '2026-09-01', reason: 'Moved' } as any, ctx);
    const [, index, , , , filter, values] = ddb.queryGSI.mock.calls[0];
    expect(index).toBe('GSI2');
    expect(filter).toBe('isActive = :isActive AND tenantId = :tenantId AND schoolId = :schoolId');
    expect(values).toEqual({ ':isActive': true, ':tenantId': TENANT, ':schoolId': SCHOOL });
    const ends = sectionEnds(ddb);
    expect(ends).toHaveLength(2);
    for (const [i, items] of ends.entries()) {
      expect(items[0].Update).toMatchObject({ ConditionExpression: 'isActive = :true', ExpressionAttributeValues: { ':isActive': false, ':endDate': i === 0 ? '2026-09-01' : '2026-09-05' } });
      expect(items[1].Update).toMatchObject({ Key: { entityKey: EntityKeyBuilder.section(SCHOOL, i === 0 ? 'sec-a' : 'sec-b') }, ConditionExpression: 'currentEnrollment > :zero' });
      expect(items[2].Put.Item).toMatchObject({ action: 'SECTION_STUDENT_DROPPED' });
    }
    // sec-b was joined after the exit date, so it is marked as covering no day.
    expect(ends[0][0].Update.UpdateExpression).not.toContain('endedBeforeBegin');
    expect(ends[1][0].Update.UpdateExpression).toContain('endedBeforeBegin = :true');
  });

  it('the cascade goes on past an association already ended, and ends one whose counter has drifted to zero without the decrement', async () => {
    const { service, ddb } = harness();
    ddb.queryGSI.mockResolvedValueOnce({ items: memberships });
    const exit = ddb.transactWrite.getMockImplementation();
    ddb.transactWrite.mockImplementation(async (_c: unknown, items: any[]) => {
      const key = items[0].Update?.Key.entityKey;
      if (key === memberships[0].entityKey) throw cancelled('ConditionalCheckFailed', 'None', 'None');
      if (key === memberships[1].entityKey && items.length === 3) throw cancelled('None', 'ConditionalCheckFailed', 'None');
      return exit?.(_c, items);
    });
    await service.markNoShow(SCHOOL, YEAR, STUDENT, ctx);
    expect(sectionEnds(ddb).map((items: any[]) => [items[0].Update.Key.entityKey, items.length])).toEqual([
      [memberships[0].entityKey, 3], [memberships[1].entityKey, 3], [memberships[1].entityKey, 2],
    ]);
  });

  const withdraw = (s: EnrollmentService) => s.withdrawStudent(SCHOOL, YEAR, STUDENT, { withdrawalDate: '2026-09-01', reason: 'Moved' } as any, ctx);
  const failSectionEnds = (ddb: ReturnType<typeof harness>['ddb']) => {
    const exit = ddb.transactWrite.getMockImplementation();
    ddb.transactWrite.mockImplementation(async (_c: unknown, items: any[]) => {
      if (items[0].Update?.Key.entityKey.startsWith('SEC_ENROLL#')) throw cancelled('TransactionConflict', 'None', 'None');
      return exit?.(_c, items);
    });
  };

  it('a classroom place that cannot be ended is tried three times, then the withdrawal answers that it is not finished', async () => {
    const { service, ddb } = harness();
    ddb.queryGSI.mockResolvedValueOnce({ items: [memberships[0]] });
    failSectionEnds(ddb);
    const err = await withdraw(service).catch((e) => e);
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({ code: 'CLASSROOMS_NOT_ENDED' });
    expect(sectionEnds(ddb)).toHaveLength(3);
    expect(service.financeWebhooks.send).toHaveBeenCalled();
  });

  it('a failed read of the classroom places is not finished either', async () => {
    const { service, ddb } = harness();
    ddb.queryGSI.mockRejectedValueOnce(new Error('throttled'));
    const err = await withdraw(service).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'CLASSROOMS_NOT_ENDED' });
  });

  it.each([
    ['withdraw', { status: 'withdrawn', exitWithdrawDate: '2026-09-01' }, withdraw],
    ['no-show', { status: 'withdrawn', exitWithdrawDate: '2026-09-01', notes: 'Marked as no-show — student never attended' },
      (s: EnrollmentService) => s.markNoShow(SCHOOL, YEAR, STUDENT, ctx)],
    ['transfer', { status: 'transferred', exitWithdrawDate: '2026-09-01' },
      (s: EnrollmentService) => s.transferStudent(SCHOOL, YEAR, STUDENT, { newSchoolId: 'school-2', effectiveDate: '2026-09-01' } as any, ctx)],
  ] as const)('%s sent again ends what was left open, and is refused once nothing is', async (_name, stored, exit) => {
    const { service, ddb } = harness({ ...stored });
    ddb.queryGSI.mockResolvedValueOnce({ items: [memberships[0]] });
    await expect(exit(service)).resolves.toMatchObject({ status: stored.status });
    expect(sectionEnds(ddb)).toHaveLength(1);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);

    ddb.queryGSI.mockResolvedValueOnce({ items: [] });
    await expect(exit(service)).rejects.toThrow(/transition/i);
  });

  it.each([
    ['withdraw', (s: EnrollmentService) => s.withdrawStudent(SCHOOL, YEAR, STUDENT, { withdrawalDate: '2026-09-01', reason: 'Moved' } as any, ctx)],
    ['no-show', (s: EnrollmentService) => s.markNoShow(SCHOOL, YEAR, STUDENT, ctx)],
  ])('%s: a transaction conflict on the association is 409 ENROLLMENT_CHANGED', async (_name, exit) => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(cancelled('TransactionConflict', 'None', 'None'));
    const err = await exit(service).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'ENROLLMENT_CHANGED' });
  });

  it('transfer: a transaction conflict on another row is 409 STUDENT_CHANGED, not ENROLLMENT_CHANGED', async () => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(cancelled('None', 'None', 'TransactionConflict', 'None'));
    const err = await service.transferStudent(SCHOOL, YEAR, STUDENT, { newSchoolId: 'school-2', effectiveDate: '2026-09-01', reason: 'Moved' } as any, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STUDENT_CHANGED' });
  });

  it('the year-end close guards on the association read by key, not on the GSI copy', async () => {
    const { service, ddb, row } = harness();
    ddb.queryGSI.mockResolvedValueOnce({ items: [{ ...row, version: 6 }] });
    await service.closeAcademicYearEnrollments(SCHOOL, YEAR, '2027-03-31', ctx);
    expect(ddb.getItem).toHaveBeenCalledWith(expect.anything(), TENANT, KEY, true);
    expect(ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':expectedVersion': 7 });
  });
});

describe('the year-end close dry run (W1C-2.5, #1554)', () => {
  it('lists every association it would graduate, counts them, and writes nothing', async () => {
    const { service, ddb, row } = harness({ version: 7, studentName: 'Asha Rai', promotionDecision: 'graduated' });
    const closedAlready = { ...row, enrollmentId: 'e-2', studentId: 'student-2', status: 'withdrawn' };
    ddb.queryGSI.mockResolvedValueOnce({ items: [row, closedAlready] });
    await expect(service.closeAcademicYearEnrollments(SCHOOL, YEAR, '2027-03-31', ctx, { dryRun: true })).resolves.toEqual({
      closed: 1, alreadyClosed: 1, errors: 0, undecided: 0, dryRun: true,
      outcomes: [{ enrollmentId: 'e-1', studentId: STUDENT, studentName: 'Asha Rai', gradeLevel: '5', status: 'graduated', promotionDecision: 'graduated' }],
    });
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('counts the associations it would close with no promotion decision', async () => {
    const { service, ddb, row } = harness({ version: 7 });
    ddb.queryGSI.mockResolvedValueOnce({ items: [row] });
    await expect(service.closeAcademicYearEnrollments(SCHOOL, YEAR, '2027-03-31', ctx, { dryRun: true })).resolves.toMatchObject({ closed: 1, undecided: 1 });
  });
});

describe('enrollment gsi1sk stays in sync on gradeLevel change (#1594)', () => {
  it('rebuilds gsi1sk in the same DynamoDB update when gradeLevel changes', async () => {
    const { service, ddb } = harness({ version: 7, gradeLevel: '5' });
    await service.updateEnrollment(SCHOOL, YEAR, STUDENT, { gradeLevel: '6' } as any, ctx);

    const [, , key, expression, values] = ddb.updateItem.mock.calls[0];
    expect(key).toBe(KEY);
    expect(expression).toContain('gradeLevel = :gradeLevel');
    expect(expression).toContain('gsi1sk = :gsi1sk');
    expect(values).toMatchObject({
      ':gradeLevel': '6',
      ':gsi1sk': `ENROLLMENT#${YEAR}#6`,
    });
  });

  it('does not touch gsi1sk when gradeLevel is not in the patch', async () => {
    const { service, ddb } = harness({ version: 7, gradeLevel: '5' });
    await service.updateEnrollment(SCHOOL, YEAR, STUDENT, { notes: 'Section transfer' } as any, ctx);

    const [, , , expression, values] = ddb.updateItem.mock.calls[0];
    expect(expression).not.toContain('gsi1sk');
    expect(values).not.toHaveProperty(':gsi1sk');
  });
});

describe('the no-show date is the school\'s day, not the UTC one', () => {
  afterEach(() => jest.useRealTimers());

  it('is the 16th in Nepal while UTC still says the 15th', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { service, ddb } = harness();
    (service as any).identityClient.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');
    await service.markNoShow(SCHOOL, YEAR, STUDENT, ctx);
    expect(Object.values(associationUpdate(ddb).ExpressionAttributeValues)).toContain('2026-12-16');
  });
});
