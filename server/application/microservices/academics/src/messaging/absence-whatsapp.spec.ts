import { ABSENCE_WHATSAPP_QUEUE, AbsenceWhatsappHandler, absenceWhatsappItem } from './absence-whatsapp';

const SCHOOL = '33333333-0000-4000-8000-000000000001';
const S1 = '11111111-0000-4000-8000-000000000001';
const S2 = '11111111-0000-4000-8000-000000000002';
const item = () => absenceWhatsappItem('tenant-a', { schoolId: SCHOOL, sendId: 'abc', date: '2026-12-18', body: 'Hi {studentFirstName} {date}', studentIds: [S1, S2] });

const ddb = (rows: Array<Record<string, unknown>> = [{ studentId: S1, firstName: 'Anu', status: 'active' }, { studentId: S2, firstName: 'Bina', status: 'active' }]) =>
  ({ getSystemClient: () => ({}), batchGetItems: jest.fn().mockResolvedValue(rows) });

describe('AbsenceWhatsappHandler', () => {
  it('renders each text from the student at delivery time and skips a missing or inactive student', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'queued' });
    const h = new AbsenceWhatsappHandler(ddb([{ studentId: S1, firstName: 'Anu', status: 'inactive' }, { studentId: S2, firstName: 'Bina', status: 'active' }]) as never, { send } as never);
    expect(await h.handle(item())).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(item().payload).not.toHaveProperty('families');
    expect(JSON.stringify(item().payload)).not.toContain('Bina');
  });

  it('skips the family of a student who has left the school', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'queued' });
    const h = new AbsenceWhatsappHandler(ddb([{ studentId: S1, firstName: 'Anu', status: 'withdrawn' }, { studentId: S2, firstName: 'Bina', status: 'graduated' }]) as never, { send } as never);
    expect(await h.handle(item())).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('queues one whatsapp-only message per family with a dedupe key per student', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'queued' });
    expect(item().kind).toBe(ABSENCE_WHATSAPP_QUEUE);
    expect(await new AbsenceWhatsappHandler(ddb() as never, { send } as never).handle(item())).toBe(2);
    expect(send.mock.calls[0][0]).toEqual({ tenantId: 'tenant-a' });
    expect(send.mock.calls[1][1]).toMatchObject({ source: 'attendance.absence_text', dedupeKey: `abc:${S2}`, recipients: [`family:${S2}`], channels: ['whatsapp'], body: 'Hi Bina 2026-12-18', category: 'attendance', studentId: S2 });

    const bsSend = jest.fn().mockResolvedValue({ status: 'queued' });
    const bsItem = absenceWhatsappItem('tenant-a', { schoolId: SCHOOL, sendId: 'abc', date: '2026-12-18', displayDate: '2083-09-03', body: 'Hi {studentFirstName} {date}', studentIds: [S2] });
    expect(await new AbsenceWhatsappHandler(ddb() as never, { send: bsSend } as never).handle(bsItem)).toBe(1);
    expect(bsSend.mock.calls[0][1].body).toBe('Hi Bina 2083-09-03');
  });

  it('counts a duplicate as already queued', async () => {
    const send = jest.fn().mockResolvedValueOnce({ status: 'duplicate' }).mockResolvedValueOnce({ status: 'queued' });
    expect(await new AbsenceWhatsappHandler(ddb() as never, { send } as never).handle(item())).toBe(1);
  });

  it('tries every family, then throws so the outbox retries (dedupe keeps a retry safe)', async () => {
    const send = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ status: 'queued' });
    await expect(new AbsenceWhatsappHandler(ddb() as never, { send } as never).handle(item())).rejects.toThrow('1 of 2 families');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips a malformed item', async () => {
    const bad = { ...item(), payload: { schoolId: SCHOOL } };
    expect(await new AbsenceWhatsappHandler(ddb() as never, { send: jest.fn() } as never).handle(bad as never)).toBe(0);
  });
});
