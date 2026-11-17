/**
 * CORE-1.B05/B06 (SEC-06, SEC-16): per-student reads bound to the student's
 * own school under flag `studentRecordSchoolBinding`.
 */
import { Logger, NotFoundException } from '@nestjs/common';
import { assertStudentAtGuardSchool } from './student-school-binding';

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
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { studentRecordSchoolBinding: mode } });
};

let lines: string[];
let write: jest.SpyInstance;
beforeEach(() => {
  lines = [];
  write = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => {
    lines.push(String(l));
    return true;
  }) as never);
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  write.mockRestore();
  withFlag(undefined);
});

describe('assertStudentAtGuardSchool', () => {
  it.each([undefined, 'off'])('flag %s: no read, no refusal (today\'s behaviour)', async (mode) => {
    withFlag(mode);
    const d = ddb({ primarySchoolId: SC });
    await expect(assertStudentAtGuardSchool(d as never, ctx(), STUDENT, GG, 'timeline', logger)).resolves.toBeUndefined();
    expect(d.getItem).not.toHaveBeenCalled();
  });

  it('enforce: the walkthrough case — a GG Parent passing ?schoolId=GG for an SC student gets 404', async () => {
    withFlag('enforce');
    await expect(
      assertStudentAtGuardSchool(ddb({ primarySchoolId: SC }) as never, ctx('Parent'), STUDENT, GG, 'timeline', logger),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(lines.some((l) => l.includes('"StudentSchoolBindingRefusal":1') && l.includes('"Reason":"other-school"') && l.includes('"Mode":"enforce"'))).toBe(true);
  });

  it('enforce: a student id that does not exist in the caller\'s tenant is a 404', async () => {
    withFlag('enforce');
    await expect(assertStudentAtGuardSchool(ddb(null) as never, ctx(), STUDENT, SC, 'sections', logger)).rejects.toBeInstanceOf(NotFoundException);
    expect(lines.some((l) => l.includes('"Reason":"not-found"') && l.includes('"Route":"sections"'))).toBe(true);
  });

  it('enforce: the student at the guard school passes', async () => {
    withFlag('enforce');
    await expect(assertStudentAtGuardSchool(ddb({ primarySchoolId: SC }) as never, ctx(), STUDENT, SC, 'timeline', logger)).resolves.toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('enforce: TenantAdmin is not bound (and is not read)', async () => {
    withFlag('enforce');
    const d = ddb({ primarySchoolId: SC });
    await expect(assertStudentAtGuardSchool(d as never, ctx('TenantAdmin'), STUDENT, GG, 'timeline', logger)).resolves.toBeUndefined();
    expect(d.getItem).not.toHaveBeenCalled();
  });

  it('warn: records the would-be refusal and lets the read through', async () => {
    withFlag('warn');
    await expect(
      assertStudentAtGuardSchool(ddb({ primarySchoolId: SC }) as never, ctx('Student'), STUDENT, GG, 'timeline', logger),
    ).resolves.toBeUndefined();
    expect(lines.some((l) => l.includes('"StudentSchoolBindingRefusal":1') && l.includes('"Mode":"warn"'))).toBe(true);
  });
});
