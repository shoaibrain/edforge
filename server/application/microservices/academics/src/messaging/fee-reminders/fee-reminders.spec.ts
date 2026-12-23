import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  FEE_REMINDER_PUSH_BODY, FeeReminderDeliveryService, feeReminderDeliverySchema, feeReminderText, type FeeReminderDeliveryDto,
} from './fee-reminders.service';
import { SystemMessageError, type SystemMessagesService } from '../system/system-messages.service';

const T = 'tenant-a';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const STU = '11111111-1111-4111-8111-111111111111';
const G1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const G2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const G3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ctx = { tenantId: T, userId: 'u1', role: 'Staff', jwtToken: 'j' } as never;

const dto = (over: Partial<FeeReminderDeliveryDto> = {}): FeeReminderDeliveryDto => ({
  schoolId: SCHOOL, studentId: STU, dedupeKey: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f', currency: 'USD', totalPaisa: 125000,
  bills: [{ invoiceNumber: 'INV-0001', amountDuePaisa: 75000, dueDate: '2083-02-01' }, { invoiceNumber: 'INV-0002', amountDuePaisa: 50000 }],
  ...over,
});

function student(guardians: unknown[], over: Record<string, unknown> = {}) {
  return { studentId: STU, firstName: 'Maya', lastName: 'Ortiz', primarySchoolId: SCHOOL, guardians, ...over };
}

function build(opts: { role?: string; student?: unknown; sendStatus?: 'queued' | 'duplicate' | 'disabled' } = {}) {
  const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(opts.student === undefined ? student([{ userId: G1 }, { userId: G2 }]) : opts.student) };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Accountant' }) };
  const send = jest.fn().mockResolvedValue({ status: opts.sendStatus ?? 'queued', sendId: 'x', recipients: 1 });
  const svc = new FeeReminderDeliveryService(ddb as never, dataScope as never, { send } as unknown as SystemMessagesService);
  return { svc, send, ddb };
}

describe('feeReminderDeliverySchema', () => {
  it('takes figures only, never free text', () => {
    expect(feeReminderDeliverySchema.safeParse(dto()).success).toBe(true);
    expect(feeReminderDeliverySchema.safeParse({ ...dto(), body: 'Pay now' }).success).toBe(false);
    expect(feeReminderDeliverySchema.safeParse(dto({ bills: [] })).success).toBe(false);
    expect(feeReminderDeliverySchema.safeParse(dto({ totalPaisa: 10.5 })).success).toBe(false);
    expect(feeReminderDeliverySchema.safeParse(dto({ bills: [{ invoiceNumber: 'INV 1 <b>', amountDuePaisa: 1 }] })).success).toBe(false);
  });
});

describe('feeReminderText', () => {
  it('names the child, each bill with its amount and due date, and the total', () => {
    expect(feeReminderText('Maya Ortiz', dto())).toBe('Fee reminder for Maya Ortiz.\nOpen bills: INV-0001: $ 750.00, due 2083-02-01; INV-0002: $ 500.00.\nTotal due: $ 1,250.00.');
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
    expect(inbox).toMatchObject({ source: 'finance.fee_reminder', category: 'billing', channels: ['in_app'], recipients: [`guardian:${G1}`, `guardian:${G2}`], dedupeKey: `${dto().dedupeKey}:inbox` });
    expect(inbox.body).toContain('INV-0001');
    expect(push).toMatchObject({ channels: ['push'], recipients: [`guardian:${G1}`, `guardian:${G2}`], body: FEE_REMINDER_PUSH_BODY, dedupeKey: `${dto().dedupeKey}:push` });
    expect(`${push.title} ${push.body}`).not.toMatch(/\d|Maya|INV/);
    for (const call of send.mock.calls) expect(call[1].channels).not.toContain('sms');
  });

  it('puts a family with no guardian login on the WhatsApp tap queue', async () => {
    const { svc, send } = build({ student: student([{ firstName: 'Primary', isPrimary: true }]) });
    const r = await svc.deliver(dto(), ctx);
    expect(r).toEqual({ status: 'queued', reach: { inApp: 0, push: 0, whatsapp: 1 } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toMatchObject({ recipients: [`family:${STU}`], channels: ['whatsapp'], dedupeKey: `${dto().dedupeKey}:whatsapp` });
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
