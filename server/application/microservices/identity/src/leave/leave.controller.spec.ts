import { STAFF_SELF_WRITE_REQ } from '../common/guards/staff-write-scope.guard';
import { LeaveController } from './leave.controller';

const tenant = { userId: 'u', tenantId: 't', email: 'e', globalRole: 'User', username: 'e' } as any;

describe('LeaveController cancel', () => {
  it.each([
    ['on a self withdraw', { [STAFF_SELF_WRITE_REQ]: true }, true],
    ['on a principal cancel', {}, false],
  ])('%s passes the matching onlyPending to the service', async (_label, flag, onlyPending) => {
    const leaveService = { cancelLeaveRequest: jest.fn().mockResolvedValue({}) };
    const ctrl = new LeaveController(leaveService as any);
    const req = { headers: {}, ...flag } as any;
    await ctrl.cancelLeaveRequest('s', 'l', { cancellationReason: 'plans changed' } as any, tenant, req);
    expect(leaveService.cancelLeaveRequest).toHaveBeenCalledWith('s', 'l', 'plans changed', expect.objectContaining({ tenantId: 't' }), { onlyPending });
  });
});
