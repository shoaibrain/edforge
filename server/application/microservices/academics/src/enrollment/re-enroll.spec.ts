/**
 * ACAD-5.B04 (#1258.1, ADR-08) — re-enroll a student who left, on the same
 * record: status checks, the one-association-per-year rule, the transaction
 * with its audit row, conflicts and the role table.
 */
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { EnrollmentService } from './enrollment.service';
import { EnrollmentController } from './enrollment.controller';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';

const YEAR = '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0';
const ctx = { tenantId: 't', userId: 'op', email: 'op', jwtToken: 'j', role: 'TenantAdmin' } as any;
const body = { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' as const };

function build(student: any, opts: { existing?: any; inScope?: boolean; transact?: jest.Mock } = {}) {
  const transactWrite = opts.transact ?? jest.fn().mockResolvedValue({});
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('STUDENT#') ? student : opts.existing)),
    transactWrite,
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const identity: any = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }]) };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isStudentInScope: () => opts.inScope ?? true, checkStudentInScope: async () => opts.inScope ?? true };
  const events: any = { publishEnrollmentCompleted: jest.fn().mockResolvedValue(undefined) };
  const svc = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
  const send = jest.fn().mockResolvedValue(undefined);
  svc.financeWebhooks = { send } as never;
  return { svc, transactWrite, send, events };
}
const leaver = (over: Record<string, unknown> = {}) => ({
  studentId: 's1', firstName: 'Priya', lastName: 'Adhikari', status: 'withdrawn', primarySchoolId: SCHOOL, currentGradeLevel: '5', withdrawalDate: '2025-07-15', ...over,
});

describe('EnrollmentService.reEnrollStudent', () => {
  it('writes the new association, the student back to active and the audit row in one transaction', async () => {
    const { svc, transactWrite, send } = build(leaver());
    const res = await svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx);
    expect(res).toMatchObject({ studentId: 's1', schoolId: SCHOOL, academicYearId: YEAR, gradeLevel: '6', status: 'enrolled', enrollmentType: 'returning' });
    const [items] = transactWrite.mock.calls[0].slice(1);
    expect(items).toHaveLength(3);
    expect(items[0].Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)' });
    expect(items[0].Put.Item).toMatchObject({ studentId: 's1', entryDate: '2026-05-01', enrollmentType: 'returning', status: 'enrolled' });
    expect(items[1].Update).toMatchObject({
      ConditionExpression: '#status = :observed AND attribute_not_exists(mergedIntoStudentId)',
      ExpressionAttributeValues: expect.objectContaining({ ':observed': 'withdrawn', ':active': 'active', ':grade': '6' }),
    });
    expect(items[1].Update.UpdateExpression).toContain('REMOVE withdrawalDate');
    expect(items[1].Update.UpdateExpression).not.toContain('primarySchoolId');
    expect(items[2].Put.Item).toMatchObject({
      entityType: 'ACADEMIC_AUDIT', action: 'STUDENT_REENROLLED', target: { type: 'Student', id: 's1' },
      before: { status: 'withdrawn', gradeLevel: '5' }, after: expect.objectContaining({ status: 'active', gradeLevel: '6' }),
    });
    expect(send).toHaveBeenCalledWith('enrollment-completed', expect.objectContaining({ enrollmentType: 'returning' }), ctx, expect.anything());
  });

  it('moves the roster to this school when the student left another one', async () => {
    const { svc, transactWrite } = build(leaver({ status: 'transferred', primarySchoolId: 'other-school' }));
    await svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx);
    expect(transactWrite.mock.calls[0][1][1].Update.UpdateExpression).toContain('primarySchoolId = :school, gsi1pk = :gsi1pk');
  });

  it.each(['active', 'pending', 'suspended'])('refuses a %s student with STUDENT_NOT_LEFT', async (status) => {
    const { svc, transactWrite } = build(leaver({ status }));
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_LEFT', meta: { status } } });
    expect(transactWrite).not.toHaveBeenCalled();
  });

  it.each(['withdrawn', 'transferred', 'graduated', 'inactive'])('accepts a %s student', async (status) => {
    const { svc } = build(leaver({ status }));
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).resolves.toMatchObject({ status: 'enrolled' });
  });

  it('refuses a year that already has an association with REENROLL_SAME_YEAR', async () => {
    const { svc } = build(leaver(), { existing: { status: 'withdrawn' } });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toMatchObject({ response: { code: 'REENROLL_SAME_YEAR', meta: { status: 'withdrawn' } } });
  });

  it('refuses an entry date outside the academic year', async () => {
    const { svc } = build(leaver());
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', { ...body, entryDate: '2025-01-01' }, ctx)).rejects.toThrow('outside the academic year');
  });

  it('refuses an unknown student and a student out of scope', async () => {
    await expect(build(undefined).svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toBeInstanceOf(NotFoundException);
    await expect(build(leaver(), { inScope: false }).svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('maps a concurrent change of the student to STUDENT_CHANGED and writes nothing else', async () => {
    const err = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
    const { svc, send } = build(leaver(), { transact: jest.fn().mockRejectedValue(err) });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toMatchObject({ response: { code: 'STUDENT_CHANGED' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('a retry of a committed re-enroll does not notify finance twice', async () => {
    const err = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'ConditionalCheckFailed' }, { Code: 'ConditionalCheckFailed' }] });
    const { svc, send } = build(leaver(), { transact: jest.fn().mockRejectedValue(err) });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).resolves.toMatchObject({ studentId: 's1' });
    expect(send).not.toHaveBeenCalled();
  });

  it('records a register EMIS id on a leaver without one, write-once; refuses another one (ACAD-REVIEW-54)', async () => {
    const { svc, transactWrite } = build(leaver());
    await svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx, { emisStudentId: '1234' });
    const update = transactWrite.mock.calls[0][1][1].Update;
    expect(update.UpdateExpression).toContain('emisStudentId = :emis, gsi7pk = :gsi7pk, gsi7sk = :gsi7sk');
    expect(update.ConditionExpression).toContain('attribute_not_exists(emisStudentId)');
    await expect(build(leaver({ emisStudentId: '9999' })).svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx, { emisStudentId: '1234' }))
      .rejects.toMatchObject({ response: { code: 'EMIS_ID_MISMATCH' } });
    const same = build(leaver({ emisStudentId: '1234' }));
    await same.svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx, { emisStudentId: '1234' });
    expect(same.transactWrite.mock.calls[0][1][1].Update.UpdateExpression).not.toContain('emisStudentId');
  });

  it('a lost race on the association is REENROLL_SAME_YEAR', async () => {
    const err = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }] });
    const { svc } = build(leaver(), { transact: jest.fn().mockRejectedValue(err) });
    await expect(svc.reEnrollStudent(SCHOOL, YEAR, 's1', body, ctx)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('POST …/students/:studentId/re-enroll role table', () => {
  it('requires enrollment:create, like POST /enrollments: TenantAdmin and Principal', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const out = await roleTable(h, {
      controller: EnrollmentController, handler: EnrollmentController.prototype.reEnrollStudent,
      params: { schoolId: SCHOOL, yearId: YEAR, studentId: 's1' }, body,
    }, async () => undefined);
    const allowed = Object.entries(out).filter(([, v]) => v === 'allow').map(([p]) => p).sort();
    expect(Object.keys(out).sort()).toEqual([...PERSONAS].sort());
    const create = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: EnrollmentController, handler: EnrollmentController.prototype.createEnrollment, body: { schoolId: SCHOOL },
    }, async () => undefined);
    expect(allowed).toEqual(Object.entries(create).filter(([, v]) => v === 'allow').map(([p]) => p).sort());
    expect(allowed).toEqual(['Principal', 'TenantAdmin']);
  });
});

describe('POST …/students/:studentId/re-enroll school binding (ACAD-REVIEW-44)', () => {
  const OWN = 'leaver-own';
  const RETURNING = 'leaver-was-here';
  const OTHER = 'leaver-other';
  const rows: Array<Record<string, any>> = [
    { tenantId: TENANT, entityKey: `STUDENT#${OWN}`, ...leaver({ studentId: OWN }) },
    { tenantId: TENANT, entityKey: `STUDENT#${RETURNING}`, ...leaver({ studentId: RETURNING, status: 'transferred', primarySchoolId: OTHER_SCHOOL }) },
    { tenantId: TENANT, entityKey: `STUDENT#${OTHER}`, ...leaver({ studentId: OTHER, primarySchoolId: OTHER_SCHOOL }) },
    { tenantId: TENANT, entityKey: `ENROLLMENT#${SCHOOL}#old#${RETURNING}`, studentId: RETURNING, schoolId: SCHOOL, status: 'transferred', gsi2pk: RETURNING, gsi2sk: 'ENROLLMENT#old' },
    { tenantId: TENANT, entityKey: `ENROLLMENT#${OTHER_SCHOOL}#old#${OTHER}`, studentId: OTHER, schoolId: OTHER_SCHOOL, status: 'withdrawn', gsi2pk: OTHER, gsi2sk: 'ENROLLMENT#old' },
  ];
  const table = {
    getClient: async () => ({}),
    getTableName: () => 'academics',
    getItem: async (_c: unknown, tenantId: string, entityKey: string) => rows.find((r) => r.tenantId === tenantId && r.entityKey === entityKey) ?? null,
    queryGSI: async (_c: unknown, _i: string, key: string, sk: string, _op: string, _f: string, values: Record<string, unknown> = {}) => ({
      items: rows.filter((r) => r.gsi2pk === key && String(r.gsi2sk).startsWith(sk) && (values[':schoolId'] === undefined || r.schoolId === values[':schoolId'])),
      hasMore: false,
    }),
  };

  async function outcomes(studentId: string): Promise<Record<Persona, string | number>> {
    const h = createAccessHarness({ service: 'academics' });
    const identity: any = { getAcademicYears: async () => [{ yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }] };
    const commit = jest.fn().mockResolvedValue('committed');
    const svc = new EnrollmentService(table as never, identity, new DataScopeService(h.identityClient, table as never), { publishEnrollmentCompleted: async () => undefined } as never, {} as never, { commit } as never);
    svc.financeWebhooks = { send: jest.fn() } as never;
    const controller = new EnrollmentController(svc, {} as never);
    const codes = new Map<string, string>();
    const out = await roleTable(h, {
      controller: EnrollmentController, handler: EnrollmentController.prototype.reEnrollStudent, params: { schoolId: SCHOOL, yearId: YEAR, studentId }, body,
    }, async (tenant, req) => {
      try {
        await controller.reEnrollStudent(SCHOOL, YEAR, studentId, body as never, tenant as never, req);
      } catch (err) {
        codes.set(tenant.userId, (err as { response?: { code?: string } }).response?.code ?? '');
        throw err;
      }
    });
    return Object.fromEntries(PERSONAS.map((p) => [p, out[p] === 403 && codes.get(`persona-${p.toLowerCase()}`) ? codes.get(`persona-${p.toLowerCase()}`)! : out[p]])) as Record<Persona, string | number>;
  }

  const refused = (leaders: string | number) => Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : p === 'Principal' ? leaders : 403]));

  it('a leaver of this school, or one who was enrolled here before, comes back', async () => {
    expect(await outcomes(OWN)).toEqual(refused('allow'));
    expect(await outcomes(RETURNING)).toEqual(refused('allow'));
  });

  it('a leaver of another school is refused STUDENT_OTHER_SCHOOL; only TenantAdmin may move them', async () => {
    expect(await outcomes(OTHER)).toEqual(refused('STUDENT_OTHER_SCHOOL'));
  });
});
