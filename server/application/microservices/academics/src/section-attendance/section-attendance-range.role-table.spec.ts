/**
 * ACAD-4.B02 (#1252.2): `GET /academics/section-attendance?from&to` keeps the
 * single-date read's permission (`attendance:view`) and student scope, over
 * the 14 personas. The paged DynamoDB read is pinned in
 * test/integration/section-attendance-range.integration.spec.ts.
 */
import { createAccessHarness, roleTable, SCHOOL, TENANT } from '../../../../test/access-harness';
import { SectionAttendanceController } from './section-attendance.controller';
import { SectionAttendanceService } from './section-attendance.service';
import { DataScopeService } from '../common/services/data-scope.service';

const SECTION = '55555555-0000-4000-8000-000000000001';
const noop = new Proxy({}, { get: () => async () => undefined });

class EmptyTable {
  async getClient() { return {}; }
  async getItem() { return null; }
  async query() { return { items: [], hasMore: false }; }
  async queryGSI() { return { items: [], hasMore: false }; }
  async queryGSI3() { return { items: [], hasMore: false }; }
}

function build() {
  const h = createAccessHarness({ service: 'academics' });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockResolvedValue({ staffId: 'staff-teacher', failed: false });
  const table = new EmptyTable();
  const service = new SectionAttendanceService(table as never, noop as never, h.identityClient, new DataScopeService(h.identityClient, table as never), noop as never, {} as never);
  return { h, controller: new SectionAttendanceController(service) };
}

const range = { sectionId: SECTION, schoolId: SCHOOL, from: '2026-11-09', to: '2026-11-18' };

afterEach(() => jest.restoreAllMocks());

describe('section attendance for a date range (ACAD-4.B02)', () => {
  it('attendance:view over the 14 personas, as the single-date read', async () => {
    const read = (query: Record<string, string>) => {
      const { h, controller } = build();
      return roleTable(
        h,
        { controller: SectionAttendanceController, handler: SectionAttendanceController.prototype.getSectionAttendanceByDate, query },
        (tenant, req) => controller.getSectionAttendanceByDate(
          SECTION, SCHOOL, query.date as string, undefined as never, tenant as never, req, query.from, query.to,
        ),
      );
    };
    const rangeTable = await read(range);
    expect(rangeTable).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow', Accountant: 403, Staff: 'allow',
      Counselor: 403, Nurse: 403, Parent: 'allow', Student: 'allow', NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
    expect(rangeTable).toEqual(await read({ sectionId: SECTION, schoolId: SCHOOL, date: '2026-11-18' }));
  });

  it('returns the grouped shape, and refuses date together with from and to', async () => {
    const { controller } = build();
    const tenant = { userId: 'tenant-admin', tenantId: TENANT, email: '', globalRole: 'TenantAdmin' };
    const req = { headers: { authorization: 'Bearer jwt' } };
    await expect(controller.getSectionAttendanceByDate(SECTION, SCHOOL, undefined as never, undefined as never, tenant as never, req as never, range.from, range.to))
      .resolves.toEqual({ ...range, dates: [] });
    await expect(controller.getSectionAttendanceByDate(SECTION, SCHOOL, '2026-11-18', undefined as never, tenant as never, req as never, range.from, range.to))
      .rejects.toMatchObject({ status: 400, response: { code: 'SECTION_ATTENDANCE_RANGE_INVALID' } });
    await expect(controller.getSectionAttendanceByDate(SECTION, SCHOOL, undefined as never, undefined as never, tenant as never, req as never, range.from, undefined))
      .rejects.toMatchObject({ status: 400, response: { code: 'SECTION_ATTENDANCE_RANGE_INVALID', meta: { fields: ['to'] } } });
  });
});
