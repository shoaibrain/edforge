import { ForbiddenException } from '@nestjs/common';
import { AcademicAggregatesStaffOnlyGuard } from './academic-aggregates-staff-only.guard';
import { FamiliesStaffOnlyGuard } from '../../families/families-staff-only.guard';
import { EnrollmentExportGuard } from '../../enrollment/enrollment-export.guard';

const req = { user: { userId: 'u', tenantId: 't', globalRole: 'TenantUser' }, headers: {}, query: { schoolId: 's' }, params: { schoolId: 's' } };
const context = { switchToHttp: () => ({ getRequest: () => req }) } as never;

describe('guards beside the permission guard, when identity cannot be asked', () => {
  const lost = () => Promise.reject(new Error('timeout'));

  it.each([
    ['academic aggregates', new AcademicAggregatesStaffOnlyGuard({ getUserRole: lost } as never)],
    ['families', new FamiliesStaffOnlyGuard({ getUserRole: lost } as never, {} as never)],
    ['enrolment export', new EnrollmentExportGuard({ checkPermission: async () => ({ allowed: false, reason: 'Permission check unavailable' }) } as never)],
  ])('%s answers try again', async (_name, guard) => {
    await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 503 });
  });

  it('still refuses someone with no role there', async () => {
    const guard = new AcademicAggregatesStaffOnlyGuard({ getUserRole: async () => null } as never);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
