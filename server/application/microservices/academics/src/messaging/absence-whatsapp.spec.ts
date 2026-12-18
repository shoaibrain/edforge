import { ABSENCE_WHATSAPP_QUEUE, AbsenceWhatsappHandler, absenceWhatsappItem } from './absence-whatsapp';

const SCHOOL = '33333333-0000-4000-8000-000000000001';
const S1 = '11111111-0000-4000-8000-000000000001';
const S2 = '11111111-0000-4000-8000-000000000002';
const item = () => absenceWhatsappItem('tenant-a', { schoolId: SCHOOL, sendId: 'abc', families: [{ studentId: S1, text: 'one' }, { studentId: S2, text: 'two' }] });

describe('AbsenceWhatsappHandler', () => {
  it('queues one whatsapp-only message per family with a dedupe key per student', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'queued' });
    expect(item().kind).toBe(ABSENCE_WHATSAPP_QUEUE);
    expect(await new AbsenceWhatsappHandler({ send } as never).handle(item())).toBe(2);
    expect(send.mock.calls[0][0]).toEqual({ tenantId: 'tenant-a' });
    expect(send.mock.calls[1][1]).toMatchObject({ source: 'attendance.absence_text', dedupeKey: `abc:${S2}`, recipients: [`family:${S2}`], channels: ['whatsapp'], body: 'two', category: 'attendance' });
  });

  it('counts a duplicate as already queued', async () => {
    const send = jest.fn().mockResolvedValueOnce({ status: 'duplicate' }).mockResolvedValueOnce({ status: 'queued' });
    expect(await new AbsenceWhatsappHandler({ send } as never).handle(item())).toBe(1);
  });

  it('tries every family, then throws so the outbox retries (dedupe keeps a retry safe)', async () => {
    const send = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ status: 'queued' });
    await expect(new AbsenceWhatsappHandler({ send } as never).handle(item())).rejects.toThrow('1 of 2 families');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips a malformed item', async () => {
    const bad = { ...item(), payload: { schoolId: SCHOOL } };
    expect(await new AbsenceWhatsappHandler({ send: jest.fn() } as never).handle(bad as never)).toBe(0);
  });
});
