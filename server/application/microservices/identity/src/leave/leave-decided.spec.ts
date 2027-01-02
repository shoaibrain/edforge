import { detailSignatureValid } from '@app/common-utils';
import { LeaveService } from './leave.service';
import { StaffLeaveDecidedPublisher } from './leave-decided';

const ctx = { tenantId: 't1', userId: 'principal-1', globalRole: 'TenantUser', jwtToken: 'j' } as never;
const pending = { staffId: 'st1', leaveId: 'l1', schoolId: 's1', status: 'pending', startDate: '2026-05-04', endDate: '2026-05-05', leaveType: 'sick' };

function build() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ ...pending }),
    updateItem: jest.fn().mockResolvedValue({ ...pending, status: 'approved' }),
    putItem: jest.fn(async (_c: unknown, _item: Record<string, unknown>) => undefined),
  };
  return { ddb, svc: new LeaveService(ddb as never, { publishEvent: jest.fn().mockResolvedValue(undefined) } as never) };
}

describe('staff leave decision notice', () => {
  it('approval and refusal each queue one outbox item', async () => {
    const { ddb, svc } = build();
    await svc.approveLeaveRequest('st1', 'l1', {} as never, ctx);
    await svc.rejectLeaveRequest('st1', 'l1', { rejectionReason: 'exam week' } as never, ctx);
    expect(ddb.putItem.mock.calls.map((c) => c[1].payload)).toEqual([
      { schoolId: 's1', staffId: 'st1', leaveId: 'l1', decision: 'approved' },
      { schoolId: 's1', staffId: 'st1', leaveId: 'l1', decision: 'declined' },
    ]);
  });

  it('the decision stands when queueing fails', async () => {
    const { ddb, svc } = build();
    ddb.putItem.mockRejectedValue(new Error('throttled'));
    await expect(svc.approveLeaveRequest('st1', 'l1', {} as never, ctx)).resolves.toBeDefined();
  });

  it('publishes a signed event without the reason', async () => {
    const send = jest.fn(async (_command: unknown) => ({ FailedEntryCount: 0 }));
    const publisher = new StaffLeaveDecidedPublisher({ EVENT_BUS_NAME: 'bus', JOB_CONTEXT_KEY: 'k' }, { send } as never);
    const detail = await publisher.handle({ tenantId: 't1', entityKey: 'o', payload: { schoolId: 's1', staffId: 'st1', leaveId: 'l1', decision: 'declined' } } as never);
    expect(detailSignatureValid(detail!, 'k')).toBe(true);
    expect(Object.keys(detail!).sort()).toEqual(['decision', 'eventType', 'leaveId', 'schoolId', 'signature', 'staffId', 'tenantId', 'timestamp']);
  });
});
