/**
 * #752 ST-4 — reading the tenant's SEA before one is set up is not an error.
 */
import { EducationOrganizationsController } from './education-organizations.controller';

const tenant = { userId: 'u', tenantId: 't', email: 'a@example.com', globalRole: 'TenantAdmin', username: 'u' } as any;
const req = { headers: { authorization: 'Bearer jwt' } } as any;

describe('GET /education-organizations/sea (ST-4)', () => {
  it('returns { item: null } when the tenant has no SEA', async () => {
    const controller = new EducationOrganizationsController({ getSEA: jest.fn().mockResolvedValue(null) } as any);
    await expect(controller.getSEA(tenant, req)).resolves.toEqual({ item: null });
  });

  it('returns the SEA when there is one', async () => {
    const sea = { stateEducationAgencyId: 1, nameOfInstitution: 'CEHRD' };
    const controller = new EducationOrganizationsController({ getSEA: jest.fn().mockResolvedValue(sea) } as any);
    await expect(controller.getSEA(tenant, req)).resolves.toBe(sea);
  });
});
