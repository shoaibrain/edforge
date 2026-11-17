/**
 * CORE-1.B04 (XM-03): the enrollment roster export needs enrollment:export
 * (the exportStaffOnly flag was removed in CORE-2.B99). Real guard chain over
 * identity's real role logic.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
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

describe('enrollment export role table (CORE-1.B04)', () => {
  it('only TenantAdmin, Principal and VicePrincipal export; Parent, Student and Staff do not', async () => {
    const out = await roleTable(harness(), route, noop);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal', 'VicePrincipal'].includes(p) ? 'allow' : 403])));
  });

  it('a Parent is refused with ENROLLMENT_EXPORT_FORBIDDEN', async () => {
    const h = harness();
    expect(await h.call(await h.persona('Parent'), route, noop)).toEqual({ allowed: false, status: 403, code: 'ENROLLMENT_EXPORT_FORBIDDEN' });
  });
});
