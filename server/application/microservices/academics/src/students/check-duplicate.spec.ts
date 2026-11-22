/**
 * CORE-3.B03 (XM-03): duplicate checks need students:create and return masked
 * results. Role table through the real guard chain; response shape through the
 * controller with a stubbed service.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsController, maskName } from './students.controller';

const noop = async () => undefined;
const match = {
  studentId: 'cccccccc-0000-4000-8000-000000000001',
  firstName: 'Aachal',
  lastName: 'Mandal',
  dateOfBirth: '2015-01-01',
  currentGradeLevel: '5',
  status: 'active',
  medicalInfo: { allergies: ['x'] },
  guardians: [{ email: 'g@example.test' }],
};

describe('check-duplicate (CORE-3.B03)', () => {
  it.each([
    ['GET', StudentsController.prototype.checkDuplicate],
    ['POST', StudentsController.prototype.checkDuplicateDetailed],
  ])('%s requires students:create: TenantAdmin and Principal only', async (_m, handler) => {
    const h = createAccessHarness({ service: 'academics' });
    const out = await roleTable(h, { controller: StudentsController, handler, query: { schoolId: SCHOOL } }, noop);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal'].includes(p) ? 'allow' : 403])));
  });

  function controller() {
    const service = {
      checkDuplicate: jest.fn().mockResolvedValue({ exists: true, matches: [match] }),
      checkDuplicateDetailed: jest.fn().mockResolvedValue([{ student: match, confidence: 'high', reason: 'Exact match on name and date of birth', reasons: ['name_dob_exact'] }]),
    };
    const c = new (StudentsController as never as new (...a: unknown[]) => StudentsController)(service, {}, {}, {}, {}, {}, {}, {});
    return c;
  }
  const tenant = { userId: 'u', tenantId: 't', globalRole: 'TenantAdmin', email: '' };
  const req = { headers: {} };

  it('GET returns ids and masked names only', async () => {
    const res = await controller().checkDuplicate('Aachal', 'Mandal', '2015-01-01', SCHOOL, tenant as never, req as never);
    expect(res).toEqual({ exists: true, matches: [{ studentId: match.studentId, firstName: 'A*****', lastName: 'M*****' }] });
  });

  it('POST returns ids, masked names, the caller\'s own date of birth, the match reasons and (ACAD-5.B05) the status — no grade, medical or guardian data', async () => {
    const res = await controller().checkDuplicateDetailed({ firstName: 'Aachal', lastName: 'Mandal', dateOfBirth: '2015-01-01', schoolId: SCHOOL }, tenant as never, req as never);
    expect(res).toEqual({
      hasDuplicates: true,
      matches: [{
        studentId: match.studentId, firstName: 'A*****', lastName: 'M*****', dateOfBirth: '2015-01-01', confidence: 'high',
        matchReasons: ['Exact match on name and date of birth'], reasonCodes: ['name_dob_exact'], status: 'active',
      }],
    });
  });

  it('maskName keeps the first letter and hides the rest', () => {
    expect(maskName('Asha')).toBe('A***');
    expect(maskName(' B ')).toBe('B*');
    expect(maskName('')).toBe('');
    expect(maskName(undefined)).toBe('');
  });
});
