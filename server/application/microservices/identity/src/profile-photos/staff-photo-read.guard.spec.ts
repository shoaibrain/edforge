import { ForbiddenException } from '@nestjs/common';
import { StaffPhotoReadGuard } from './staff-photo-read.guard';

function ctx(user: Record<string, unknown>, staffId = 'staff-1') {
  const req = { user, params: { staffId }, headers: { authorization: 'Bearer jwt' } };
  return { switchToHttp: () => ({ getRequest: () => req }) } as any;
}

describe('StaffPhotoReadGuard (R4B-6 BA5)', () => {
  const db = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn() };
  const staffRead = { canActivate: jest.fn() };
  const guard = new StaffPhotoReadGuard(db as any, staffRead as any);

  beforeEach(() => jest.clearAllMocks());

  it('lets TenantAdmin through without a read', async () => {
    await expect(guard.canActivate(ctx({ userId: 'a', tenantId: 't', globalRole: 'TenantAdmin' }))).resolves.toBe(true);
    expect(db.getItem).not.toHaveBeenCalled();
  });

  it('lets the staff member read their own photo without a staff role', async () => {
    db.getItem.mockResolvedValue({ staffId: 'staff-1', userId: 'u1' });
    await expect(guard.canActivate(ctx({ userId: 'u1', tenantId: 't', globalRole: 'TenantUser' }))).resolves.toBe(true);
    expect(staffRead.canActivate).not.toHaveBeenCalled();
  });

  it('defers to StaffReadGuard for anyone else', async () => {
    db.getItem.mockResolvedValue({ staffId: 'staff-1', userId: 'u1' });
    staffRead.canActivate.mockRejectedValue(new ForbiddenException());
    await expect(guard.canActivate(ctx({ userId: 'parent', tenantId: 't', globalRole: 'TenantUser' }))).rejects.toBeInstanceOf(ForbiddenException);
    staffRead.canActivate.mockResolvedValue(true);
    await expect(guard.canActivate(ctx({ userId: 'teacher', tenantId: 't', globalRole: 'TenantUser' }))).resolves.toBe(true);
  });
});
