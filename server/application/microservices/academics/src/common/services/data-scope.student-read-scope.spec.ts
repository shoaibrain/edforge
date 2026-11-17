/**
 * CORE-2.B01 (XM-02, POL-05 recommended default): a school-scope caller's
 * per-student check also requires the student to be at, or to have been
 * enrolled at, the caller's school.
 */
import { DataScopeService, type DataScope } from './data-scope.service';

const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const SC = 'bbbbbbbb-0000-4000-8000-000000000001';
const GG = 'bbbbbbbb-0000-4000-8000-000000000002';
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: TENANT, userId: 'u', email: '', role: 'TenantUser', jwtToken: 'j' };

function service(student: { primarySchoolId: string } | null, pastSchools: string[] = []) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, tenantId: string, key: string) => (tenantId === TENANT && key === `STUDENT#${STUDENT}` ? student : null)),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, _sk: string, _op: string, _f: string, values: Record<string, string>) => ({
      items: pastSchools.filter((s) => s === values[':schoolId']).map((schoolId) => ({ schoolId })),
      hasMore: false,
    })),
  };
  return { svc: new DataScopeService({} as never, ddb as never), ddb };
}
const school = (schoolId: string, role = 'Principal'): DataScope => ({ type: 'school', schoolId, role });

describe('DataScopeService.checkStudentInScope (CORE-2.B01)', () => {
  it('same school: allowed', async () => {
    await expect(service({ primarySchoolId: SC }).svc.checkStudentInScope(school(SC), STUDENT, ctx)).resolves.toBe(true);
  });

  it('other school: denied', async () => {
    await expect(service({ primarySchoolId: SC }).svc.checkStudentInScope(school(GG, 'Accountant'), STUDENT, ctx)).resolves.toBe(false);
  });

  it('past enrollment at the caller\'s school (POL-05 historical access): allowed', async () => {
    await expect(service({ primarySchoolId: SC }, [GG]).svc.checkStudentInScope(school(GG), STUDENT, ctx)).resolves.toBe(true);
  });

  it('a student id unknown in the caller\'s tenant: denied', async () => {
    await expect(service(null).svc.checkStudentInScope(school(SC), STUDENT, ctx)).resolves.toBe(false);
  });

  it('TenantAdmin is not bound', async () => {
    const { svc, ddb } = service({ primarySchoolId: SC });
    await expect(svc.checkStudentInScope({ type: 'school', schoolId: GG, role: 'TenantAdmin' }, STUDENT, ctx)).resolves.toBe(true);
    expect(ddb.getItem).not.toHaveBeenCalled();
  });

  it('section and student scopes keep their list check', async () => {
    const { svc, ddb } = service({ primarySchoolId: SC });
    await expect(svc.checkStudentInScope({ type: 'section', schoolId: SC, studentIds: [STUDENT] }, STUDENT, ctx)).resolves.toBe(true);
    await expect(svc.checkStudentInScope({ type: 'student', schoolId: SC, studentIds: ['other'] }, STUDENT, ctx)).resolves.toBe(false);
    expect(ddb.getItem).not.toHaveBeenCalled();
  });
});
