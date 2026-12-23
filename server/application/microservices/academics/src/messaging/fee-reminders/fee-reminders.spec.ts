import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  FEE_REMINDER_PUSH_BODY, FeeReminderDeliveryService, feeReminderDeliverySchema, feeReminderText, type FeeReminderDeliveryDto,
} from './fee-reminders.service';
import { FeeRemindersController } from './fee-reminders.controller';
import { FinanceFeeReminderReader, type FinanceFeeReminder } from './finance-fee-reminder-reader';
import { SystemMessageError, type SystemMessagesService } from '../system/system-messages.service';

const T = 'tenant-a';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const STU = '11111111-1111-4111-8111-111111111111';
const G1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const G2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const G3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ctx = { tenantId: T, userId: 'u1', role: 'Staff', jwtToken: 'j' } as never;

const NOTE = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const dto = (over: Partial<FeeReminderDeliveryDto> = {}): FeeReminderDeliveryDto => ({ schoolId: SCHOOL, studentId: STU, noteId: NOTE, ...over });
const recorded = (over: Partial<FinanceFeeReminder> = {}): FinanceFeeReminder => ({
  noteId: NOTE, studentId: STU, currency: 'USD', totalPaisa: 125000, billCount: 2,
  bills: [{ invoiceNumber: 'INV-0001', amountDuePaisa: 75000, dueDate: '2083-02-01' }, { invoiceNumber: 'INV-0002', amountDuePaisa: 50000 }],
  ...over,
});

function student(guardians: unknown[], over: Record<string, unknown> = {}) {
  return { studentId: STU, firstName: 'Maya', lastName: 'Ortiz', primarySchoolId: SCHOOL, guardians, ...over };
}

function build(opts: { role?: string; student?: unknown; sendStatus?: 'queued' | 'duplicate' | 'disabled'; reminder?: FinanceFeeReminder | null } = {}) {
  const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(opts.student === undefined ? student([{ userId: G1 }, { userId: G2 }]) : opts.student) };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Accountant' }) };
  const send = jest.fn().mockResolvedValue({ status: opts.sendStatus ?? 'queued', sendId: 'x', recipients: 1 });
  const finance = { reminder: jest.fn().mockResolvedValue(opts.reminder === undefined ? recorded() : opts.reminder) };
  const svc = new FeeReminderDeliveryService(ddb as never, dataScope as never, { send } as unknown as SystemMessagesService, finance as unknown as FinanceFeeReminderReader);
  return { svc, send, ddb, finance };
}

describe('feeReminderDeliverySchema', () => {
  it('takes ids only: no figures, no text', () => {
    expect(feeReminderDeliverySchema.safeParse(dto()).success).toBe(true);
    expect(feeReminderDeliverySchema.safeParse({ ...dto(), body: 'Pay now' }).success).toBe(false);
    expect(feeReminderDeliverySchema.safeParse({ ...dto(), totalPaisa: 1 }).success).toBe(false);
    expect(feeReminderDeliverySchema.safeParse({ ...dto(), bills: [{ invoiceNumber: 'INV-9999', amountDuePaisa: 1 }] }).success).toBe(false);
    expect(feeReminderDeliverySchema.safeParse(dto({ noteId: 'not-a-uuid' })).success).toBe(false);
  });
});

describe('POST /messages/fee-reminders', () => {
  const tenant = { tenantId: T, userId: 'u1', email: '', emailVerified: true, globalRole: 'Accountant', username: 'u1' } as never;
  const req = { headers: { authorization: 'Bearer j' } } as never;

  it('refuses a made-up amount in the request with 400 and sends nothing', async () => {
    const { svc, send, finance } = build();
    const controller = new FeeRemindersController(svc);
    const forged = { ...dto(), totalPaisa: 1, bills: [{ invoiceNumber: 'INV-0001', amountDuePaisa: 1 }] };
    await expect(controller.deliver(forged, tenant, req)).rejects.toMatchObject({ status: 400, response: { code: 'FEE_REMINDER_INVALID' } });
    expect(finance.reminder).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('puts finance\'s recorded figures in the message, read under the caller\'s token', async () => {
    const { svc, send, finance } = build({ reminder: recorded({ totalPaisa: 990000, billCount: 1, bills: [{ invoiceNumber: 'INV-0777', amountDuePaisa: 990000, dueDate: '2083-03-01' }] }) });
    await new FeeRemindersController(svc).deliver(dto(), tenant, req);
    expect(finance.reminder).toHaveBeenCalledWith(SCHOOL, NOTE, expect.objectContaining({ tenantId: T, jwtToken: 'j' }));
    expect(send.mock.calls[0][1].body).toBe('Fee reminder for Maya Ortiz.\nOpen bills: INV-0777: $ 9,900.00, due 2083-03-01.\nTotal due: $ 9,900.00.');
  });
});

describe('FinanceFeeReminderReader', () => {
  const ok = (data: unknown) => ({ get: jest.fn().mockResolvedValue({ data }) });
  it('reads the reminder from finance under the caller token', async () => {
    const http = ok(recorded());
    await expect(new FinanceFeeReminderReader(http as never).reminder(SCHOOL, NOTE, ctx)).resolves.toEqual(recorded());
    expect(http.get).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`/finance/schools/${SCHOOL}/fee-reminders/${NOTE}$`)), {}, ctx);
  });
  it('answers null on 404 and refuses an answer it cannot read', async () => {
    const nf = { get: jest.fn().mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404 } })) };
    await expect(new FinanceFeeReminderReader(nf as never).reminder(SCHOOL, NOTE, ctx)).resolves.toBeNull();
    await expect(new FinanceFeeReminderReader(ok({ ...recorded(), totalPaisa: 1.5 }) as never).reminder(SCHOOL, NOTE, ctx)).rejects.toThrow();
  });
});

describe('feeReminderText', () => {
  it('names the child, each bill with its amount and due date, and the total', () => {
    expect(feeReminderText('Maya Ortiz', recorded())).toBe('Fee reminder for Maya Ortiz.\nOpen bills: INV-0001: $ 750.00, due 2083-02-01; INV-0002: $ 500.00.\nTotal due: $ 1,250.00.');
  });

  it('says how many more bills the total covers', () => {
    expect(feeReminderText('Maya Ortiz', recorded({ billCount: 12 }))).toContain('INV-0002: $ 500.00; 10 more.');
  });
});

describe('FeeReminderDeliveryService.deliver', () => {
  it.each(['TenantAdmin', 'Principal', 'Accountant'])('lets %s send', async (role) => {
    const { svc } = build({ role });
    await expect(svc.deliver(dto(), ctx)).resolves.toMatchObject({ status: 'queued' });
  });

  it('refuses the vice principal with 403: a reminder is a money job', async () => {
    const { svc, send } = build({ role: 'VicePrincipal' });
    await expect(svc.deliver(dto(), ctx)).rejects.toMatchObject({ status: 403, response: { code: 'FEE_REMINDER_NOT_ALLOWED' } });
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['Teacher', 'Staff', 'Parent', 'Student', 'Nurse'])('refuses %s', async (role) => {
    const { svc, send } = build({ role });
    await expect(svc.deliver(dto(), ctx)).rejects.toBeInstanceOf(ForbiddenException);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a reminder finance has not recorded, or one for another student, and sends nothing', async () => {
    for (const reminder of [null, recorded({ studentId: G3 })]) {
      const { svc, send } = build({ reminder });
      await expect(svc.deliver(dto(), ctx)).rejects.toMatchObject({ status: 404, response: { code: 'FEE_REMINDER_NOT_FOUND' } });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('refuses a student of another school', async () => {
    const { svc } = build({ student: student([{ userId: G1 }], { primarySchoolId: 'other' }) });
    await expect(svc.deliver(dto(), ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('sends the bills in-app and a content-free push to each guardian with a login, no SMS', async () => {
    const { svc, send } = build({ student: student([{ userId: G1 }, { userId: G2 }, { userId: G3, contactRestricted: true }, { firstName: 'No login' }]) });
    const r = await svc.deliver(dto(), ctx);
    expect(r).toEqual({ status: 'queued', reach: { inApp: 2, push: 2, whatsapp: 0 } });
    expect(send).toHaveBeenCalledTimes(2);
    const [inbox, push] = send.mock.calls.map((c) => c[1]);
    expect(inbox).toMatchObject({ source: 'finance.fee_reminder', category: 'billing', channels: ['in_app'], recipients: [`guardian:${G1}`, `guardian:${G2}`], dedupeKey: `${NOTE}:inbox` });
    expect(inbox.body).toContain('INV-0001');
    expect(push).toMatchObject({ channels: ['push'], recipients: [`guardian:${G1}`, `guardian:${G2}`], body: FEE_REMINDER_PUSH_BODY, dedupeKey: `${NOTE}:push` });
    expect(`${push.title} ${push.body}`).not.toMatch(/\d|Maya|INV/);
    for (const call of send.mock.calls) expect(call[1].channels).not.toContain('sms');
  });

  it('puts a family with no guardian login on the WhatsApp tap queue', async () => {
    const { svc, send } = build({ student: student([{ firstName: 'Primary', isPrimary: true }]) });
    const r = await svc.deliver(dto(), ctx);
    expect(r).toEqual({ status: 'queued', reach: { inApp: 0, push: 0, whatsapp: 1 } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toMatchObject({ recipients: [`family:${STU}`], channels: ['whatsapp'], dedupeKey: `${NOTE}:whatsapp` });
  });

  it('answers no_family for a student with no guardian on record', async () => {
    const { svc, send } = build({ student: student([]) });
    await expect(svc.deliver(dto(), ctx)).resolves.toEqual({ status: 'no_family' });
    expect(send).not.toHaveBeenCalled();
  });

  it('answers duplicate on a repeat and disabled when system messages are off', async () => {
    await expect(build({ sendStatus: 'duplicate' }).svc.deliver(dto(), ctx)).resolves.toMatchObject({ status: 'duplicate' });
    const off = build({ sendStatus: 'disabled' });
    await expect(off.svc.deliver(dto(), ctx)).resolves.toEqual({ status: 'disabled' });
    expect(off.send).toHaveBeenCalledTimes(1);
  });

  it('turns a bad message into 400', async () => {
    const { svc, send } = build();
    send.mockRejectedValueOnce(new SystemMessageError('SYSTEM_MESSAGE_BODY_INVALID', 'too long'));
    await expect(svc.deliver(dto(), ctx)).rejects.toBeInstanceOf(BadRequestException);
  });
});
