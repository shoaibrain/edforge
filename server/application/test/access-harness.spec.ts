/**
 * Access harness self-test (CORE-0.B02): the rule-6 personas resolve as
 * intended, and role tables run for identity and academics routes as well as
 * finance (whose specs exercise the original entry point).
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT } from './access-harness';
import { RolesAdminController } from '../microservices/identity/src/roles/roles.controller';
import { FamiliesController } from '../microservices/academics/src/families/families.controller';
import { FamiliesStaffOnlyGuard } from '../microservices/academics/src/families/families-staff-only.guard';
import { DataScopeService } from '../microservices/academics/src/common/services/data-scope.service';

const noop = async () => undefined;

describe('access harness personas', () => {
  it('builds every rule-6 row', async () => {
    const h = createAccessHarness({ service: 'identity' });
    for (const p of PERSONAS) await expect(h.persona(p)).resolves.toMatchObject({ tenantId: TENANT });
  });

  it('InactiveRole holds a deactivated row, ExpiredRole an expired one, OtherSchoolRole a role elsewhere only', async () => {
    const h = createAccessHarness({ service: 'identity' });
    const rows = () => [...h.table.rows.values()];
    const inactive = await h.persona('InactiveRole');
    expect(rows().find((r) => r.userId === inactive.userId && r.schoolId === SCHOOL)?.isActive).toBe(false);
    const expired = await h.persona('ExpiredRole');
    expect(new Date(rows().find((r) => r.userId === expired.userId)?.expiresAt).getTime()).toBeLessThan(Date.now());
    const other = await h.persona('OtherSchoolRole');
    expect(rows().filter((r) => r.userId === other.userId).map((r) => r.schoolId)).toEqual([OTHER_SCHOOL]);
    const none = await h.persona('NoRole');
    expect(rows().filter((r) => r.userId === none.userId)).toEqual([]);
  });
});

describe('role tables beyond finance', () => {
  it('identity: POST /roles/backfill-from-staff is TenantAdmin only (SEC-01, CORE-1.B01)', async () => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const out = await roleTable(h, { controller: RolesAdminController, handler: RolesAdminController.prototype.backfillRoleAssignments }, noop);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403])));
  });

  it('academics: GET families follows students:view at the school while familiesStaffOnly is off (SEC-05 baseline)', async () => {
    const h = createAccessHarness({
      service: 'academics',
      guards: new Map([[FamiliesStaffOnlyGuard, (_r, identity) => new FamiliesStaffOnlyGuard(identity, new DataScopeService(identity, {} as never))]]),
    });
    const out = await roleTable(
      h,
      { controller: FamiliesController, handler: FamiliesController.prototype.listFamilies, params: { schoolId: SCHOOL } },
      noop,
    );
    expect(out).toMatchObject({
      TenantAdmin: 'allow',
      Principal: 'allow',
      Teacher: 'allow',
      Parent: 'allow',
      Student: 'allow',
      NoRole: 403,
      InactiveRole: 403,
      ExpiredRole: 403,
      OtherSchoolRole: 403,
    });
  });
});
