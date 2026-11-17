/** CORE-6.B05 — StaffStatusChanged goes on the bus as identity's event, and a refusal throws for a retry. */
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { StaffStatusEventPublisher, staffStatusChangedItem } from './staff-status-event';

const plan = { staffId: 's1', from: 'active', to: 'terminated', effectiveDate: '2026-11-17', scheduled: false, effects: [] } as never;

describe('StaffStatusChanged publisher (CORE-6.B05)', () => {
  it('the outbox item carries the event detail', () => {
    expect(staffStatusChangedItem('t1', plan, new Date('2026-11-17T10:00:00Z'))).toMatchObject({
      kind: 'STAFF_STATUS_CHANGED', status: 'pending',
      payload: { eventType: 'StaffStatusChanged', tenantId: 't1', staffId: 's1', previousStatus: 'active', newStatus: 'terminated', effectiveDate: '2026-11-17' },
    });
  });

  it('publishes with identity as the source; a rejected entry or a missing bus throws', async () => {
    const detail = staffStatusChangedItem('t1', plan).payload;
    const send = jest.fn().mockResolvedValue({ FailedEntryCount: 0 });
    await new StaffStatusEventPublisher({ EVENT_BUS_NAME: 'bus' }, { send } as never).publish(detail);
    expect(PutEventsCommand).toHaveBeenCalled();
    const cmd = send.mock.calls[0][0];
    expect((cmd.params ?? cmd.input).Entries[0]).toMatchObject({ Source: 'edforge.identity-service', DetailType: 'StaffStatusChanged', EventBusName: 'bus' });
    send.mockResolvedValueOnce({ FailedEntryCount: 1, Entries: [{ ErrorCode: 'ThrottlingException' }] });
    await expect(new StaffStatusEventPublisher({ EVENT_BUS_NAME: 'bus' }, { send } as never).publish(detail)).rejects.toThrow('ThrottlingException');
    await expect(new StaffStatusEventPublisher({}, { send } as never).publish(detail)).rejects.toThrow('EVENT_BUS_NAME');
  });
});
