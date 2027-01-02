const academicFlagOn = jest.fn();
jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), academicFlagOn: (...a: unknown[]) => academicFlagOn(...a) }));

import { signDetail } from '@app/common-utils';
import { StaffLeaveNotice } from './staff-leave-notice';

const KEY = 'test-key';
const now = new Date('2026-05-01T10:00:00.000Z');
const detail = (decision: 'approved' | 'declined', at = now) => signDetail(
  { eventType: 'StaffLeaveDecided', timestamp: at.toISOString(), tenantId: 't1', schoolId: 's1', staffId: 'st1', leaveId: 'l1', decision },
  KEY,
) as Record<string, unknown>;
const event = (d: unknown) => ({ source: 'edforge.identity-service', 'detail-type': 'StaffLeaveDecided', detail: d });

describe('StaffLeaveNotice', () => {
  const send = jest.fn().mockResolvedValue({ status: 'queued' });
  const notice = new StaffLeaveNotice({ send }, { JOB_CONTEXT_KEY: KEY });
  beforeEach(() => { send.mockClear(); academicFlagOn.mockResolvedValue(true); });

  it.each([['approved', 'Leave approved'], ['declined', 'Leave declined']] as const)('tells the person their leave was %s', async (decision, title) => {
    expect(await notice.handle(event(detail(decision)), now)).toBe('queued');
    expect(send).toHaveBeenCalledWith({ tenantId: 't1' }, expect.objectContaining({ recipients: ['staff:st1'], title, dedupeKey: `l1:${decision}`, link: '/people/leave' }));
  });

  it('sends nothing while the switch is off', async () => {
    academicFlagOn.mockResolvedValue(false);
    expect(await notice.handle(event(detail('approved')), now)).toBe('off');
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a changed or old event', async () => {
    expect(await notice.handle(event({ ...detail('approved'), staffId: 'other' }), now)).toBe('refused');
    expect(await notice.handle(event(detail('approved', new Date('2026-04-01T00:00:00Z'))), now)).toBe('refused');
    expect(send).not.toHaveBeenCalled();
  });
});
