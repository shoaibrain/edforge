/** #2671 — what a bill's message will say and who it will reach, before anything is issued. */

import { ForbiddenException } from '@nestjs/common';
import { BillingMessagesService, billingMessageText, billingPreviewSchema } from './billing-messages.service';

const SCHOOL = '33333333-0000-4000-8000-000000000001';
const id = (n: number) => `55555555-0000-4000-8000-00000000000${n}`;
const context = { tenantId: 'tenant-1', userId: 'staff-user', jwtToken: 'token', email: '', role: 'Staff' } as never;

const guardian = (over: Record<string, unknown>) => ({ guardianId: 'g', firstName: 'Sam', lastName: 'Lane', isPrimary: true, ...over });
const student = (n: number, guardians: unknown[], school = SCHOOL) => ({
  entityKey: `STUDENT#${id(n)}`, studentId: id(n), primarySchoolId: school, firstName: 'Ava', lastName: `Lane${n}`, guardians,
});

function build(rows: Array<ReturnType<typeof student>>, role = 'Accountant') {
  const byKey = new Map(rows.map((r) => [r.entityKey, r]));
  const ddb: any = {
    getClient: jest.fn(async () => ({})),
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
      student(4, [guardian({ guardianId: 'g4', contactRestricted: true, userId: '44444444-0000-4000-8000-000000000004' })]),
      student(5, []),
    ]);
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
