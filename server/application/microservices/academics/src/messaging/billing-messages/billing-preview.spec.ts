/** #2671 — what a bill's message will say and who it will reach, before anything is issued. */

import { createHash } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { BillingMessagesService, billingMessageText, billingPreviewSchema } from './billing-messages.service';

const SCHOOL = '33333333-0000-4000-8000-000000000001';
const id = (n: number) => `55555555-0000-4000-8000-00000000000${n}`;
const context = { tenantId: 'tenant-1', userId: 'staff-user', jwtToken: 'token', email: '', role: 'Staff' } as never;

const PHONE = '+1 555 010 0100';
const guardian = (over: Record<string, unknown>) => ({ guardianId: 'g', firstName: 'Sam', lastName: 'Lane', isPrimary: true, phone: PHONE, ...over });
const consent = (over: Record<string, unknown> = {}) => ({
  status: 'granted', phoneDigest: createHash('sha256').update('tenant-1\u000015550100100').digest('hex'), ...over,
});
const student = (n: number, guardians: unknown[], school = SCHOOL) => ({
  entityKey: `STUDENT#${id(n)}`, studentId: id(n), primarySchoolId: school, firstName: 'Ava', lastName: `Lane${n}`, guardians,
});

function build(rows: Array<ReturnType<typeof student>>, role = 'Accountant', consents: Record<string, unknown> = {}) {
  const byKey = new Map(rows.map((r) => [r.entityKey, r]));
  const ddb: any = {
    getClient: jest.fn(async () => ({})),
    getSystemClient: () => ({}),
    query: jest.fn(async () => ({ items: rows, hasMore: false })),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      const found = Object.entries(consents).find(([studentId]) => key.includes(studentId));
      return found ? found[1] : null;
    }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => byKey.get(k.entityKey)).filter(Boolean)),
  };
  const messages: any = { send: jest.fn() };
  const service = new BillingMessagesService(ddb, { resolveScope: jest.fn(async () => ({ role })) } as any, messages, {} as any);
  return { service, messages };
}

const parent = guardian({ userId: '44444444-0000-4000-8000-000000000001' });

describe('billing message preview (#2671)', () => {
  it('counts families once, by how each will get the bill, and sends nothing', async () => {
    const { service, messages } = build([
      student(1, [parent]),
      student(2, [parent]),
      student(3, [guardian({ guardianId: 'g3', firstName: 'Noor' })]),
      student(4, [guardian({ guardianId: 'g4', phone: '+1 555 010 0400', contactRestricted: true, userId: '44444444-0000-4000-8000-000000000004' })]),
      student(5, []),
    ], 'Accountant', { [id(3)]: consent() });
    const r = await service.preview({ schoolId: SCHOOL, studentIds: [1, 2, 3, 4, 5].map(id) }, context);
    expect(r.families).toEqual([
      { payer: { name: 'Sam Lane' }, channel: 'app', studentIds: [id(1), id(2)] },
      { payer: { name: 'Noor Lane' }, channel: 'whatsapp', studentIds: [id(3)] },
      { channel: 'none', studentIds: [id(4)] },
      { channel: 'none', studentIds: [id(5)] },
    ]);
    expect(r.totals).toEqual({ students: 5, families: 4, app: 1, whatsapp: 1, none: 2 });
    expect(r.message).toBeUndefined();
    expect(messages.send).not.toHaveBeenCalled();
  });

  it('does not reach a parent marked "no contact" on another child', async () => {
    const sibling = student(2, [guardian({ guardianId: 'g9', phone: '+1 555 010 0900', userId: '44444444-0000-4000-8000-000000000001', contactRestricted: true })]);
    const { service } = build([student(1, [parent]), sibling]);
    const r = await service.preview({ schoolId: SCHOOL, studentIds: [id(1)] }, context);
    expect(r.families).toEqual([{ channel: 'none', studentIds: [id(1)] }]);
  });

  it.each([
    ['no_phone', { phone: undefined }, consent()],
    ['phone_needs_country_code', { phone: '555 010 0100' }, consent()],
    ['no_consent', {}, null],
    ['consent_withdrawn', {}, consent({ status: 'withdrawn' })],
    ['consent_phone_changed', { phone: '+1 555 010 0199' }, consent()],
  ])('does not count a family the WhatsApp list cannot open (%s)', async (reason, over, row) => {
    const { service } = build([student(1, [guardian(over)])], 'Accountant', row ? { [id(1)]: row } : {});
    const r = await service.preview({ schoolId: SCHOOL, studentIds: [id(1)] }, context);
    expect(r.families).toEqual([{ payer: { name: 'Sam Lane' }, channel: 'none', blockedReason: reason, studentIds: [id(1)] }]);
    expect(r.totals).toMatchObject({ families: 1, whatsapp: 0, none: 1 });
  });

  it('counts siblings of a parent with no login once, by the contact, and each student once', async () => {
    const rows = [
      student(1, [guardian({ guardianId: 'a', contactId: 'c-1' })]),
      student(2, [guardian({ guardianId: 'b', contactId: 'c-1' })]),
    ];
    const both = build(rows, 'Accountant', { [id(1)]: consent(), [id(2)]: consent() });
    const r = await both.service.preview({ schoolId: SCHOOL, studentIds: [id(1), id(2), id(1)] }, context);
    expect(r.families).toEqual([{ payer: { name: 'Sam Lane' }, channel: 'whatsapp', studentIds: [id(1), id(2)] }]);

    const one = build(rows, 'Accountant', { [id(1)]: consent() });
    const partly = await one.service.preview({ schoolId: SCHOOL, studentIds: [id(1), id(2)] }, context);
    expect(partly.families).toEqual([{ payer: { name: 'Sam Lane' }, channel: 'none', blockedReason: 'no_consent', studentIds: [id(1), id(2)] }]);
  });

  it('reads the primary guardian of those who may be contacted, as the WhatsApp list does', async () => {
    const { service } = build([student(1, [
      guardian({ guardianId: 'other', firstName: 'Lee', isPrimary: false, phone: undefined }),
      guardian({ guardianId: 'main', firstName: 'Noor' }),
    ])], 'Accountant', { [id(1)]: consent() });
    const r = await service.preview({ schoolId: SCHOOL, studentIds: [id(1)] }, context);
    expect(r.families).toEqual([{ payer: { name: 'Noor Lane' }, channel: 'whatsapp', studentIds: [id(1)] }]);
  });

  it('words the message as the sent invoice will, with no number yet', async () => {
    const { service, messages } = build([student(1, [parent])]);
    const sample = { studentId: id(1), amountPaisa: 1250000, currency: 'USD', dueDate: '2027-01-15' };
    const r = await service.preview({ schoolId: SCHOOL, studentIds: [id(1)], sample }, context);
    expect(r.message).toEqual(billingMessageText('Ava Lane1', { kind: 'invoice', number: '[invoice number]', ...sample }));
    expect(messages.send).not.toHaveBeenCalled();
  });

  it('leaves out students of another school', async () => {
    const { service } = build([student(1, [parent], '33333333-0000-4000-8000-000000000009')]);
    const sample = { studentId: id(1), amountPaisa: 1 };
    const r = await service.preview({ schoolId: SCHOOL, studentIds: [id(1), id(2)], sample }, context);
    expect(r).toEqual({ families: [], totals: { students: 0, families: 0, app: 0, whatsapp: 0, none: 0 }, notFound: [id(1), id(2)] });
  });

  it('is for finance staff only', async () => {
    const { service } = build([student(1, [parent])], 'Teacher');
    await expect(service.preview({ schoolId: SCHOOL, studentIds: [id(1)] }, context)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('takes 1 to 200 students and no text', () => {
    const ok = { schoolId: SCHOOL, studentIds: [id(1)] };
    expect(billingPreviewSchema.safeParse(ok).success).toBe(true);
    expect(billingPreviewSchema.safeParse({ ...ok, studentIds: [] }).success).toBe(false);
    expect(billingPreviewSchema.safeParse({ ...ok, studentIds: Array(201).fill(id(1)) }).success).toBe(false);
    expect(billingPreviewSchema.safeParse({ ...ok, body: 'hi' }).success).toBe(false);
  });
});
