/**
 * CORE-1.B05/B06 (SEC-06, SEC-16): per-student reads bound to the student's
 * own school (the studentRecordSchoolBinding flag was removed in CORE-2.B99).
 */
import { Logger, NotFoundException } from '@nestjs/common';
import { assertStudentAtGuardSchool } from './student-school-binding';
import { captureEmf } from '../../../../test/emf-capture';

const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const SC = 'bbbbbbbb-0000-4000-8000-000000000001';
const GG = 'bbbbbbbb-0000-4000-8000-000000000002';
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const logger = new Logger('test');

function ddb(student: Record<string, unknown> | null) {
  return {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, tenantId: string, key: string) =>
      tenantId === TENANT && key === `STUDENT#${STUDENT}` ? student : null,
    ),
  };
}
const ctx = (role = 'User') => ({ tenantId: TENANT, userId: 'u', email: '', role, jwtToken: 'j' });

beforeEach(() => jest.spyOn(logger, 'warn').mockImplementation(() => undefined));

describe('assertStudentAtGuardSchool', () => {
  it('the walkthrough case — a GG Parent passing ?schoolId=GG for an SC student gets 404', async () => {
    const emf = captureEmf();
    try {
      await expect(
        assertStudentAtGuardSchool(ddb({ primarySchoolId: SC }) as never, ctx('Parent'), STUDENT, GG, 'timeline', logger),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(emf.of('SchoolBindingViolation')).toEqual([expect.objectContaining({ Service: 'academics', route: 'timeline', reason: 'OTHER_SCHOOL_READ' })]);
    } finally {
      emf.restore();
    }
  });

  it('a student id that does not exist in the caller\'s tenant is a 404', async () => {
    await expect(assertStudentAtGuardSchool(ddb(null) as never, ctx(), STUDENT, SC, 'sections', logger)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('the student at the guard school passes', async () => {
    await expect(assertStudentAtGuardSchool(ddb({ primarySchoolId: SC }) as never, ctx(), STUDENT, SC, 'timeline', logger)).resolves.toBeUndefined();
  });

  it('a missing guard school is a 404', async () => {
    await expect(assertStudentAtGuardSchool(ddb({ primarySchoolId: SC }) as never, ctx(), STUDENT, undefined, 'timeline', logger)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('TenantAdmin is not bound (and is not read)', async () => {
    const d = ddb({ primarySchoolId: SC });
    await expect(assertStudentAtGuardSchool(d as never, ctx('TenantAdmin'), STUDENT, GG, 'timeline', logger)).resolves.toBeUndefined();
    expect(d.getItem).not.toHaveBeenCalled();
  });
});
