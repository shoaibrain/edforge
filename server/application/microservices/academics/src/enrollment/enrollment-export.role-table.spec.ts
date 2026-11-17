/**
 * CORE-1.B04 (XM-03): the enrollment roster export under flag
 * `exportStaffOnly`. Real guard chain over identity's real role logic.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, type Persona } from '../../../../test/access-harness';
import { EnrollmentController } from './enrollment.controller';
import { EnrollmentExportGuard } from './enrollment-export.guard';

const noop = async () => undefined;
const route = {
  controller: EnrollmentController,
  handler: EnrollmentController.prototype.exportEnrollments,
  params: { schoolId: SCHOOL, yearId: 'y' },
};
const harness = () =>
  createAccessHarness({
    service: 'academics',
    guards: new Map([[EnrollmentExportGuard, (_r, identity) => new EnrollmentExportGuard(identity)]]),
  });
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { exportStaffOnly: mode } });
};
afterEach(() => withFlag(undefined));

/** enrollment:view holders — includes Parent and Student (the XM-03 leak). */
const BASELINE: Record<Persona, 'allow' | number> = {
  TenantAdmin: 'allow',
  Principal: 'allow',
  VicePrincipal: 'allow',
  Teacher: 403,
  Accountant: 403,
  Staff: 403,
  Counselor: 403,
  Nurse: 403,
  Parent: 'allow',
  Student: 'allow',
  NoRole: 403,
  InactiveRole: 403,
  ExpiredRole: 403,
  OtherSchoolRole: 403,
};

describe('enrollment export role table (CORE-1.B04)', () => {
  it('flag unset, off and warn keep today\'s behaviour', async () => {
    for (const mode of [undefined, 'off', 'warn']) {
      withFlag(mode);
      expect(await roleTable(harness(), route, noop)).toEqual(BASELINE);
    }
  });

  it('enforce: only TenantAdmin, Principal and VicePrincipal export; Staff is not widened', async () => {
    withFlag('enforce');
    const out = await roleTable(harness(), route, noop);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal', 'VicePrincipal'].includes(p) ? 'allow' : 403])));
  });

  it('enforce refuses a Parent with ENROLLMENT_EXPORT_FORBIDDEN; warn records the metric', async () => {
    const lines: string[] = [];
    const spy = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => {
      lines.push(String(l));
      return true;
    }) as never);
    try {
      withFlag('warn');
      let h = harness();
      expect(await h.call(await h.persona('Parent'), route, noop)).toEqual({ allowed: true });
      expect(lines.some((l) => l.includes('"EnrollmentExportRefusal":1') && l.includes('"Mode":"warn"'))).toBe(true);
      withFlag('enforce');
      h = harness();
      expect(await h.call(await h.persona('Parent'), route, noop)).toEqual({ allowed: false, status: 403, code: 'ENROLLMENT_EXPORT_FORBIDDEN' });
    } finally {
      spy.mockRestore();
    }
  });
});
