import { GUARDS_METADATA } from '@nestjs/common/constants';
import { StaffController } from './staff.controller';
import { StaffReadGuard } from '../common/guards/staff-read.guard';

/**
 * Staff records are read only by callers who may read staff (FIN-H.6). The
 * by-email lookup is called by academics for a Teacher resolving their own
 * staff record, and a Teacher holds a staff role, so that caller still passes.
 */
const guardsOf = (method: keyof StaffController): unknown[] =>
  Reflect.getMetadata(GUARDS_METADATA, StaffController.prototype[method] as object) ?? [];

describe('StaffController read guards', () => {
  it.each(['getStaffByEmail', 'listStaff', 'searchStaff'] as const)('%s requires StaffReadGuard', (method) => {
    expect(guardsOf(method)).toContain(StaffReadGuard);
  });
});
