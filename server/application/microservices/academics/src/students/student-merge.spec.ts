/**
 * ACAD-5.B06 (#1258.4) — merge: the pure row rewrite and guardian union, the
 * refusals before any write, and the role table. The transaction is proven
 * over DynamoDB Local in test/integration/student-merge.integration.spec.ts.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { StudentMergeService } from './student-merge.service';
import { mergeGuardians, rewriteForMerge, rewriteRow } from './student-merge';
import { StudentWriteSchoolGuard } from './student-write-school.guard';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;
const g = (over: Record<string, unknown>) => ({ guardianId: 'x', firstName: 'Kamala', lastName: 'Rai', relationship: 'mother', isPrimary: true, hasPortalAccess: false, canPickup: true, ...over }) as any;
const student = (id: string, over: Record<string, unknown> = {}) => ({
  studentId: id, firstName: 'Priya', lastName: 'Adhikari', dateOfBirth: '2015-02-03', primarySchoolId: SCHOOL, status: 'active', currentGradeLevel: '6', guardians: [], version: 1, ...over,
}) as any;

describe('rewriteRow', () => {
  it('moves every key, index key and id to the survivor, and the denormalised name', () => {
    const row = { tenantId: 't', entityKey: `ENROLLMENT#s#y#${B}`, studentId: B, gsi2pk: B, gsi1sk: `ENROLLMENT#y#${B}`, studentName: 'Old', nested: { ids: [B, 'other'] }, n: 3 };
    expect(rewriteRow(row, B, A, 'Priya Adhikari')).toEqual({
      tenantId: 't', entityKey: `ENROLLMENT#s#y#${A}`, studentId: A, gsi2pk: A, gsi1sk: `ENROLLMENT#y#${A}`, studentName: 'Priya Adhikari', nested: { ids: [A, 'other'] }, n: 3,
    });
  });

  it('does not add a studentName the row did not have', () => {
    expect(rewriteRow({ tenantId: 't', entityKey: `X#${B}` }, B, A, 'N')).toEqual({ tenantId: 't', entityKey: `X#${A}` });
  });
});

describe('mergeGuardians', () => {
  it('adds only guardians the survivor lacks, never as primary and with no portal link', () => {
    const survivor = [g({ phone: '9801234567' })];
    const duplicate = [
      g({ phone: '980-123-4567', firstName: 'K.' }),
      g({ firstName: 'Ramesh', relationship: 'father', phone: '9812222222', userId: 'portal', linkStatus: 'linked', hasPortalAccess: true, portalIntent: true }),
      g({ phone: undefined, email: undefined }),
    ];
    const { guardians, added } = mergeGuardians(survivor, duplicate);
    expect(added).toBe(1);
    expect(guardians[1]).toEqual(expect.objectContaining({ firstName: 'Ramesh', isPrimary: false, hasPortalAccess: false }));
    for (const k of ['userId', 'linkStatus', 'portalIntent']) expect(guardians[1]).not.toHaveProperty(k);
  });
});

describe('rewriteForMerge', () => {
  it('moves a document to the survivor but leaves its file at the uploaded storage key', () => {
    const doc = { tenantId: 't', entityKey: `STUDENT_DOCUMENT#${B}#d`, studentId: B, storageKey: `tenants/t/academics/students/s/${B}/d` };
    expect(rewriteForMerge(doc, B, A)).toEqual({ ...doc, entityKey: `STUDENT_DOCUMENT#${A}#d`, studentId: A });
  });
});

describe('StudentMergeService refusals', () => {
  function build(students: Record<string, any>, over: { scope?: any; rows?: any[]; taken?: boolean } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'tbl',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
        const id = key.replace('STUDENT#', '');
        return key.startsWith('STUDENT#') ? students[id] : over.taken ? { entityKey: key } : undefined;
      }),
      queryGSI: jest.fn(async (_c: unknown, _i: string, pk: string) => ({ items: pk === B ? over.rows ?? [] : [], hasMore: false })),
      query: jest.fn(async () => ({ items: [], hasMore: false })),
    };
    const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(over.scope ?? { type: 'school' }) };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new StudentMergeService(ddb, dataScope, audit), audit };
  }
  const dry = { schoolId: SCHOOL, duplicateStudentId: B, dryRun: true };
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

  it('a record into itself, a section-scoped caller, a missing or other-school record', async () => {
    expect(await code(build({ [A]: student(A) }).svc.merge(A, { ...dry, duplicateStudentId: A }, ctx))).toBe('MERGE_SAME_STUDENT');
    expect(await code(build({ [A]: student(A), [B]: student(B) }, { scope: { type: 'section' } }).svc.merge(A, dry, ctx))).toBe('MERGE_SCHOOL_ONLY');
    expect(await code(build({ [A]: student(A) }).svc.merge(A, dry, ctx))).toBe('STUDENT_NOT_FOUND');
    expect(await code(build({ [A]: student(A), [B]: student(B, { primarySchoolId: 'other' }) }).svc.merge(A, dry, ctx))).toBe('STUDENT_OTHER_SCHOOL');
  });

  it('records that are not a likely match, or already merged', async () => {
    expect(await code(build({ [A]: student(A), [B]: student(B, { firstName: 'Sita', dateOfBirth: '2014-01-01' }) }).svc.merge(A, dry, ctx))).toBe('MERGE_NOT_A_MATCH');
    expect(await code(build({ [A]: student(A), [B]: student(B, { mergedIntoStudentId: A }) }).svc.merge(A, dry, ctx))).toBe('STUDENT_ALREADY_MERGED');
  });

  it('a row that would land on one the survivor has is MERGE_CONFLICT', async () => {
    const rows = [{ tenantId: 't', entityKey: `ENROLLMENT#s#y#${B}`, entityType: 'ENROLLMENT', enrollmentId: 'e', studentId: B }];
    expect(await code(build({ [A]: student(A), [B]: student(B) }, { rows, taken: true }).svc.merge(A, dry, ctx))).toBe('MERGE_CONFLICT');
  });

  it('more rows than one transaction holds is MERGE_TOO_LARGE', async () => {
    const rows = Array.from({ length: 49 }, (_, i) => ({ tenantId: 't', entityKey: `SCH_ATTEND#2026-01-${i}#${B}`, entityType: 'SCHOOL_ATTENDANCE', studentId: B }));
    expect(await code(build({ [A]: student(A), [B]: student(B) }, { rows }).svc.merge(A, dry, ctx))).toBe('MERGE_TOO_LARGE');
  });

  it('a real merge is refused while acadStudentMerge is off; a dry run writes nothing', async () => {
    const { svc, audit } = build({ [A]: student(A), [B]: student(B) });
    expect(await code(svc.merge(A, { schoolId: SCHOOL, duplicateStudentId: B }, ctx))).toBe('STUDENT_MERGE_DISABLED');
    expect(await svc.merge(A, dry, ctx)).toMatchObject({ dryRun: true, moved: {} });
    expect(audit.commit).not.toHaveBeenCalled();
  });
});

describe('POST /academics/students/:id/merge role table', () => {
  it('requires students:delete, like DELETE /students/:id: TenantAdmin and Principal', async () => {
    const guards = new Map<any, any>([[StudentWriteSchoolGuard, () => ({ canActivate: async () => true })]]);
    const out = await roleTable(createAccessHarness({ service: 'academics', guards }), {
      controller: StudentsController, handler: StudentsController.prototype.mergeStudents, params: { id: A }, body: { schoolId: SCHOOL, duplicateStudentId: B },
    }, async () => undefined);
    const del = await roleTable(createAccessHarness({ service: 'academics', guards }), {
      controller: StudentsController, handler: StudentsController.prototype.deleteStudent, params: { id: A }, query: { schoolId: SCHOOL },
    }, async () => undefined);
    expect(out).toEqual(del);
    expect(PERSONAS.filter((p) => out[p] === 'allow').sort()).toEqual(['Principal', 'TenantAdmin']);
  });
});
