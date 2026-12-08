/**
 * ACAD-5.B08 (#1259) — admission refusals that happen before any write, the
 * body schema, conflict mapping and the role table. The transaction itself is
 * proven over DynamoDB Local in test/integration/admission.integration.spec.ts.
 */
import { admissionSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AdmissionsController } from './admissions.controller';
import { AdmissionsService, stableId } from './admissions.service';
import { StudentWriteSchoolGuard } from './student-write-school.guard';

const YEAR = '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0';
const STUDENT = '2d5e9f1a-3b4c-4d5e-8f60-91a2b3c4d5e6';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;
const student = { schoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', gender: 'female', currentGradeLevel: '1' };
const enrollment = { gradeLevel: '1', enrollmentType: 'new', enrollmentDate: '2026-05-01' };

function build(over: { scope?: any; family?: any; memberOf?: string; transact?: jest.Mock } = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('FAMILY#') ? over.family : undefined)),
    queryGSI2: jest.fn(async () => ({ items: over.memberOf ? [{ familyId: over.memberOf }] : [] })),
  };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(over.scope ?? { type: 'school' }) };
  const audit: any = { commit: over.transact ?? jest.fn().mockResolvedValue('committed') };
  const students: any = {
    checkDuplicateDetailed: jest.fn().mockResolvedValue([]),
    planStudent: jest.fn(async () => ({ client: {}, student: { studentId: STUDENT, studentNumber: 'N-1', firstName: 'Asha', lastName: 'Rai', status: 'pending' }, guardians: [], queued: [], contactItems: [] })),
    outboxPut: jest.fn(),
    afterStudentCreated: jest.fn(),
  };
  const enrollments: any = {
    buildEnrollment: jest.fn(async () => ({ enrollment: { enrollmentId: 'e-1', gradeLevel: '1' }, entryDate: '2026-05-01', year: {} })),
    announceEnrollment: jest.fn(),
    planReEnroll: jest.fn(async () => ({
      items: [{ Put: {} }, { Update: {} }], event: { schoolId: SCHOOL, action: 'STUDENT_REENROLLED', target: { type: 'Student', id: STUDENT }, after: {} },
      enrollment: { enrollmentId: 'e-2' }, student: { studentId: STUDENT, studentNumber: 'N-9', firstName: 'Asha', lastName: 'Rai' }, finish: jest.fn(),
    })),
  };
  return { svc: new AdmissionsService(ddb, dataScope, audit, students, enrollments), students, enrollments, audit };
}

describe('admissionSchema', () => {
  it('takes either a new student or a returning one, not both or neither', () => {
    expect(admissionSchema.safeParse({ student, enrollment }).success).toBe(true);
    expect(admissionSchema.safeParse({ reEnrollStudentId: STUDENT, enrollment }).success).toBe(true);
    expect(admissionSchema.safeParse({ student, reEnrollStudentId: STUDENT, enrollment }).success).toBe(false);
    expect(admissionSchema.safeParse({ enrollment }).success).toBe(false);
  });

  it('a family is an existing family id or a new family, not both', () => {
    const create = { name: 'Rai family', primaryContact: { name: 'Hari Rai' } };
    expect(admissionSchema.safeParse({ student, enrollment, family: { familyId: STUDENT } }).success).toBe(true);
    expect(admissionSchema.safeParse({ student, enrollment, family: { create } }).success).toBe(true);
    expect(admissionSchema.safeParse({ student, enrollment, family: { familyId: STUDENT, create } }).success).toBe(false);
  });
});

describe('stableId', () => {
  it('is a v4-shaped UUID, the same for a retry and different per part, request and tenant', () => {
    const id = stableId('t', 'r', 'student');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableId('t', 'r', 'student')).toBe(id);
    expect(new Set([id, stableId('t', 'r', 'enrollment'), stableId('t', 'r2', 'student'), stableId('t2', 'r', 'student')]).size).toBe(4);
  });
});

describe('AdmissionsService.admit refusals', () => {
  it('a student for another school is SCHOOL_MISMATCH', async () => {
    await expect(build().svc.admit(SCHOOL, YEAR, { student: { ...student, schoolId: 'other' }, enrollment } as any, ctx)).rejects.toMatchObject({ response: { code: 'SCHOOL_MISMATCH' } });
  });

  it('a family while families are off is FAMILY_GROUPS_DISABLED', async () => {
    process.env.FAMILY_GROUPS_ENABLED = 'false';
    try {
      await expect(build().svc.admit(SCHOOL, YEAR, { student, enrollment, family: { familyId: STUDENT } } as any, ctx)).rejects.toMatchObject({ response: { code: 'FAMILY_GROUPS_DISABLED' } });
    } finally {
      delete process.env.FAMILY_GROUPS_ENABLED;
    }
  });

  it('a section-scoped caller is ADMISSION_SCHOOL_ONLY', async () => {
    await expect(build({ scope: { type: 'section', studentIds: [] } }).svc.admit(SCHOOL, YEAR, { student, enrollment } as any, ctx)).rejects.toMatchObject({ response: { code: 'ADMISSION_SCHOOL_ONLY' } });
  });

  it('a likely duplicate names the records, never another child\'s name, and writes nothing', async () => {
    const { svc, students, audit } = build();
    students.checkDuplicateDetailed.mockResolvedValue([
      { student: { studentId: 'x', firstName: 'Asha', lastName: 'Rai', status: 'withdrawn' }, confidence: 'high', reasons: ['name_dob_exact'] },
      { student: { studentId: 'y', status: 'active' }, confidence: 'low', reasons: ['surname_dob'] },
    ]);
    const err = await svc.admit(SCHOOL, YEAR, { student, enrollment } as any, ctx).catch((e) => e);
    expect(err.response).toEqual(expect.objectContaining({ code: 'ADMISSION_POSSIBLE_DUPLICATE', meta: { matches: [{ studentId: 'x', confidence: 'high', reasonCodes: ['name_dob_exact'], status: 'withdrawn' }] } }));
    expect(JSON.stringify(err.response)).not.toContain('Asha');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('an unknown or inactive family is FAMILY_NOT_FOUND', async () => {
    await expect(build({ family: undefined }).svc.admit(SCHOOL, YEAR, { student, enrollment, family: { familyId: STUDENT } } as any, ctx)).rejects.toMatchObject({ response: { code: 'FAMILY_NOT_FOUND' } });
    await expect(build({ family: { familyId: STUDENT, isActive: false, schoolId: SCHOOL } }).svc.admit(SCHOOL, YEAR, { student, enrollment, family: { familyId: STUDENT } } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'FAMILY_NOT_FOUND' } });
  });

  it('a returning student in another family is STUDENT_IN_OTHER_FAMILY', async () => {
    const { svc } = build({ family: { familyId: STUDENT, isActive: true, schoolId: SCHOOL }, memberOf: 'other-family' });
    const svcAny = svc as any;
    svcAny.dynamoDBClient.getItem = jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('FAMILY#') ? { familyId: key.endsWith('other-family') ? 'other-family' : STUDENT, isActive: true, schoolId: SCHOOL } : undefined));
    await expect(svc.admit(SCHOOL, YEAR, { reEnrollStudentId: STUDENT, enrollment, family: { familyId: STUDENT } } as any, ctx)).rejects.toMatchObject({ response: { code: 'STUDENT_IN_OTHER_FAMILY' } });
  });

  it('a returning student carries every write of the re-enroll plan, its portal-access moves included (ACAD-REVIEW-52)', async () => {
    const { svc, enrollments, audit } = build();
    const access = [{ Update: { Key: { entityKey: 'GUARDIAN_LINK#u#s' } } }, { Put: { Item: { entityType: 'OUTBOX' } } }];
    enrollments.planReEnroll.mockImplementation(async () => ({
      items: [{ Put: {} }, { Update: {} }, ...access], event: { schoolId: SCHOOL, action: 'STUDENT_REENROLLED', target: { type: 'Student', id: STUDENT }, after: {} },
      enrollment: { enrollmentId: 'e-2' }, student: { studentId: STUDENT, studentNumber: 'N-9', firstName: 'Asha', lastName: 'Rai' }, finish: jest.fn(),
    }));
    await svc.admit(SCHOOL, YEAR, { reEnrollStudentId: STUDENT, enrollment } as any, ctx);
    expect(audit.commit.mock.calls[0][2]).toEqual(expect.arrayContaining(access));
  });

  it('maps a cancelled transaction to the part that failed', async () => {
    const err = Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
    const { svc } = build({ family: { familyId: STUDENT, isActive: true, schoolId: SCHOOL }, transact: jest.fn().mockRejectedValue(err) });
    await expect(svc.admit(SCHOOL, YEAR, { student, enrollment, family: { familyId: STUDENT } } as any, ctx)).rejects.toMatchObject({ response: { code: 'FAMILY_CHANGED' } });
  });

  it('a committed admission runs the after-steps once; an already-recorded one does not', async () => {
    const first = build();
    await first.svc.admit(SCHOOL, YEAR, { student, enrollment } as any, ctx);
    expect(first.students.afterStudentCreated).toHaveBeenCalledTimes(1);
    expect(first.enrollments.announceEnrollment).toHaveBeenCalledTimes(1);
    const retry = build({ transact: jest.fn().mockResolvedValue('already-recorded') });
    await retry.svc.admit(SCHOOL, YEAR, { student, enrollment } as any, ctx);
    expect(retry.students.afterStudentCreated).not.toHaveBeenCalled();
  });
});

describe('POST …/admissions role table', () => {
  it('requires students:create: TenantAdmin and Principal', async () => {
    const guards = new Map<any, any>([[StudentWriteSchoolGuard, () => ({ canActivate: async () => true })]]);
    const out = await roleTable(createAccessHarness({ service: 'academics', guards }), {
      controller: AdmissionsController, handler: AdmissionsController.prototype.admit, params: { schoolId: SCHOOL, yearId: YEAR }, body: { student, enrollment },
    }, async () => undefined);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal'].includes(p) ? 'allow' : 403])));
  });
});
