import { GUARDS_METADATA } from '@nestjs/common/constants';
import { FeeStructuresController } from './fee-structures.controller';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { PermissionGuard } from '../common/guards/permission.guard';

const SCHOOL = '22222222-2222-4222-8222-222222222222';
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const tenant = { userId: 'caller-1', tenantId: 'tenant-1', email: '', globalRole: 'TenantAdmin' } as any;

describe('FeeStructuresController.usage', () => {
  it('passes the year label or id to the service', async () => {
    const service = { usage: jest.fn().mockResolvedValue({ items: [] }) };
    const controller = new FeeStructuresController(service as any);

    await controller.usage(SCHOOL, '2083', undefined as any, tenant, req);
    await controller.usage(SCHOOL, undefined as any, 'year-1', tenant, req);

    expect(service.usage.mock.calls[0].slice(0, 2)).toEqual([SCHOOL, { academicYear: '2083', academicYearId: undefined }]);
    expect(service.usage.mock.calls[1].slice(0, 2)).toEqual([SCHOOL, { academicYear: undefined, academicYearId: 'year-1' }]);
  });

  it('is finance-staff only and declared before :id', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, FeeStructuresController.prototype.usage);
    expect(guards).toEqual([PermissionGuard, FinanceStaffGuard]);
    const methods = Object.getOwnPropertyNames(FeeStructuresController.prototype);
    expect(methods.indexOf('usage')).toBeLessThan(methods.indexOf('get'));
  });
});
