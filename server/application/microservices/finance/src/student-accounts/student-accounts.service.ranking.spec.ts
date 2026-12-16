/**
 * The account list ranked by what is past due (`sort`, `minDaysLate`,
 * `limit`) and each row's payer contact (`include=payerContact`).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { billingAccountResponseSchema } from '@aibrains/shared-types';
import { StudentAccountsService } from './student-accounts.service';
import { parseRankingQuery } from './student-accounts.controller';

const SCHOOL = '33333333-3333-4333-8333-333333333333';
const ctx = { tenantId: 'tenant-x', userId: 'u', role: 'Principal', jwtToken: 'jwt' } as any;
const sid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

const account = (studentId: string, balance = 500) => ({
  tenantId: 'tenant-x', entityKey: `BILLING_ACCOUNT#${SCHOOL}#${studentId}`, entityType: 'BILLING_ACCOUNT',
  accountId: `11111111-1111-4111-8111-1111111111${studentId.slice(-2)}`,
  studentId, schoolId: SCHOOL, studentName: 'S', balance, totalPaid: 0, lastPaymentDate: null,
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', createdBy: 'u', updatedBy: 'u', version: 1,
});
const inv = (studentId: string, status: string, amountDue: number, dueDate: string) => ({ studentId, schoolId: SCHOOL, status, amountDue, dueDate });

function build(
  invoices: Record<string, unknown[]>,
  opts: { failOn?: string; morePages?: string; accounts?: string[]; contacts?: Map<string, unknown> | Error; directory?: Map<string, unknown> } = {},
) {
  const queryGSI = jest.fn<any>(async (...args: unknown[]) => {
    const [, , , sk] = args as string[];
    if (sk === opts.failOn) throw new Error('throttled');
    if (sk === opts.morePages) return { items: [], hasMore: true, lastEvaluatedKey: Buffer.from('{"k":"v"}').toString('base64') };
    if (sk === 'BILLING_ACCOUNT') return { items: (opts.accounts ?? []).map((s) => account(s)), hasMore: false };
    return { items: invoices[sk] ?? [], hasMore: false };
  });
  const batchGetItems = jest.fn<any>(async (_client: unknown, keys: Array<{ entityKey: string }>) =>
    keys.map((k) => account(k.entityKey.split('#').pop()!)));
  const payerContacts = jest.fn<any>(async () => {
    if (opts.contacts instanceof Error) throw opts.contacts;
    return opts.contacts ?? new Map();
  });
  const ddb = { getClient: jest.fn<any>().mockResolvedValue({}), getItem: jest.fn<any>(), queryGSI, batchGetItems };
  const identity = {
    getStudentDirectoryBySchool: jest.fn<any>().mockResolvedValue(opts.directory ?? new Map()),
    getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu'),
    listFamilies: jest.fn<any>().mockResolvedValue([]),
    directReads: { payerContacts },
  };
  return { svc: new StudentAccountsService(ddb as never, identity as never), queryGSI, batchGetItems, payerContacts };
}

// 5 Dec in Kathmandu.
beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-04T20:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
});
afterEach(() => { jest.useRealTimers(); });

const school = {
  'INVOICE#overdue#': [
    inv(sid(1), 'overdue', 300, '2026-11-25'), // 10 days late
    inv(sid(2), 'overdue', 1000, '2026-11-30'), // 5 days late
    inv(sid(3), 'overdue', 300, '2026-10-26'), // 40 days late
    inv(sid(4), 'overdue', 50, '2026-10-26'), // 40 days late
  ],
  'INVOICE#issued#': [
    inv(sid(1), 'issued', 200, '2026-12-20'), // not due: open, not overdue
    inv(sid(5), 'issued', 900, '2026-12-10'), // nothing past due: never ranked
  ],
  'INVOICE#partially_paid#': [inv(sid(2), 'partially_paid', 100, '2026-12-01')],
};

describe('list(sort)', () => {
  it('sort=overdueAmount ranks highest first, ties broken by daysLate then studentId; nothing-past-due accounts are out', async () => {
    const { svc, batchGetItems } = build(school);
    const res = await svc.list(SCHOOL, ctx, { sort: 'overdueAmount' });
    expect(res.items.map((a) => [a.studentId, a.overdueAmount, a.daysLate])).toEqual([
      [sid(2), 1100, 5],
      [sid(3), 300, 40],
      [sid(1), 300, 10],
      [sid(4), 50, 40],
    ]);
    expect(res).toMatchObject({ hasMore: false, sort: 'overdueAmount' });
    expect(res).not.toHaveProperty('lastEvaluatedKey');
    expect(res).not.toHaveProperty('partial');
    expect(batchGetItems).toHaveBeenCalledTimes(1);
    expect(res.items[0]).toMatchObject({ openInvoiceCount: 2, oldestDueDate: '2026-11-30' });
    for (const a of res.items) expect(() => billingAccountResponseSchema.parse(a)).not.toThrow();
  });

  it('sort=daysLate ranks the longest late first, ties broken by overdueAmount then studentId', async () => {
    const { svc } = build(school);
    const res = await svc.list(SCHOOL, ctx, { sort: 'daysLate' });
    expect(res.items.map((a) => a.studentId)).toEqual([sid(3), sid(4), sid(1), sid(2)]);
  });

  it('minDaysLate keeps only accounts at least that late; limit cuts the ranking', async () => {
    const { svc } = build(school);
    expect((await svc.list(SCHOOL, ctx, { sort: 'overdueAmount', minDaysLate: 10 })).items.map((a) => a.studentId))
      .toEqual([sid(3), sid(1), sid(4)]);
    expect((await svc.list(SCHOOL, ctx, { sort: 'daysLate', limit: 2 })).items.map((a) => a.studentId))
      .toEqual([sid(3), sid(4)]);
  });

  it('limit defaults to 20 and stops at 100', async () => {
    const many = { 'INVOICE#overdue#': Array.from({ length: 120 }, (_, i) => inv(sid(i + 1), 'overdue', 10 + i, '2026-11-01')) };
    const { svc, batchGetItems } = build(many);
    expect((await svc.list(SCHOOL, ctx, { sort: 'overdueAmount' })).items).toHaveLength(20);
    expect((await svc.list(SCHOOL, ctx, { sort: 'overdueAmount', limit: 500 })).items).toHaveLength(100);
    expect(batchGetItems.mock.calls[1][1]).toHaveLength(100);
  });

  it('a failed or ceilinged open-invoice read answers partial with no rows', async () => {
    const failed = build(school, { failOn: 'INVOICE#issued#' });
    expect(await failed.svc.list(SCHOOL, ctx, { sort: 'overdueAmount' }))
      .toEqual({ items: [], hasMore: false, sort: 'overdueAmount', partial: true });
    const ceiling = build(school, { morePages: 'INVOICE#overdue#' });
    expect(await ceiling.svc.list(SCHOOL, ctx, { sort: 'daysLate' }))
      .toEqual({ items: [], hasMore: false, sort: 'daysLate', partial: true });
    expect(failed.batchGetItems).not.toHaveBeenCalled();
  });

  it('enriches with the student directory and applies the enrollment filter', async () => {
    const directory = new Map([
      [sid(2), { fullName: 'Two Full', gradeLevel: '6', status: 'active' }],
      [sid(3), { fullName: 'Three Full', gradeLevel: '7', status: 'withdrawn' }],
    ]);
    const { svc } = build(school, { directory });
    const res = await svc.list(SCHOOL, ctx, { sort: 'overdueAmount', enrollment: 'active' });
    expect(res.items.map((a) => [a.studentId, a.studentFullName, a.gradeLevel])).toEqual([[sid(2), 'Two Full', '6']]);
  });

  it('without sort the page is unchanged, and rows gain oldestDueDate and daysLate', async () => {
    const { svc, batchGetItems } = build(school, { accounts: [sid(1), sid(6)] });
    const res = await svc.list(SCHOOL, ctx, {});
    expect(res).not.toHaveProperty('sort');
    expect(batchGetItems).not.toHaveBeenCalled();
    expect(res.items[0]).toMatchObject({ studentId: sid(1), overdueAmount: 300, openInvoiceCount: 2, oldestDueDate: '2026-11-25', daysLate: 10 });
    expect(res.items[1]).toMatchObject({ studentId: sid(6), overdueAmount: 0, openInvoiceCount: 0 });
    expect(res.items[1]).not.toHaveProperty('oldestDueDate');
    expect(res.items[1]).not.toHaveProperty('daysLate');
  });
});

describe('list(include=payerContact)', () => {
  const contacts = new Map<string, unknown>([
    [sid(2), { name: 'Contact Parent', relationship: 'mother', phone: '9800000000', source: 'contact' }],
    [sid(3), { name: 'Guardian Parent', relationship: 'father', source: 'guardian' }],
    [sid(1), null],
  ]);

  it('adds the payer contact to each returned row; a student it could not read is left without the field', async () => {
    const { svc, payerContacts } = build(school, { contacts });
    const res = await svc.list(SCHOOL, ctx, { sort: 'overdueAmount', include: 'payerContact' });
    expect(payerContacts).toHaveBeenCalledWith([sid(2), sid(3), sid(1), sid(4)], ctx);
    const byId = new Map(res.items.map((a) => [a.studentId, a]));
    expect(byId.get(sid(2))?.payerContact).toEqual(contacts.get(sid(2)));
    expect(byId.get(sid(3))?.payerContact).toEqual(contacts.get(sid(3)));
    expect(byId.get(sid(1))?.payerContact).toBeNull();
    expect(byId.get(sid(4))).not.toHaveProperty('payerContact');
    for (const a of res.items) expect(() => billingAccountResponseSchema.parse(a)).not.toThrow();
  });

  it('is not read unless asked for, and a failed read leaves the field out', async () => {
    const plain = build(school, { contacts, accounts: [sid(2)] });
    expect((await plain.svc.list(SCHOOL, ctx, {})).items[0]).not.toHaveProperty('payerContact');
    expect(plain.payerContacts).not.toHaveBeenCalled();

    const failed = build(school, { contacts: new Error('AccessDenied'), accounts: [sid(2)] });
    const [row] = (await failed.svc.list(SCHOOL, ctx, { include: 'payerContact' })).items;
    expect(row).not.toHaveProperty('payerContact');
    expect(row).toMatchObject({ studentId: sid(2), overdueAmount: 1100 });
  });
});

describe('follow-up ranking when plan rows cannot be read', () => {
  it('warns that plans were left out of the scores', async () => {
    const { svc } = build(school, { failOn: 'INSTALMENT#', accounts: [sid(1), sid(2)] });
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    await svc.list(SCHOOL, ctx, { sort: 'followUp' } as any);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('instalment plans unread'));
  });
});

describe('parseRankingQuery', () => {
  it('accepts the documented values and treats blanks as absent', () => {
    expect(parseRankingQuery({ sort: 'daysLate', minDaysLate: '30', include: 'payerContact' }))
      .toEqual({ sort: 'daysLate', minDaysLate: 30, include: 'payerContact' });
    expect(parseRankingQuery({ sort: '', minDaysLate: '', include: '' })).toEqual({});
    expect(parseRankingQuery({})).toEqual({});
  });

  it.each([{ sort: 'balance' }, { minDaysLate: '-1' }, { minDaysLate: '2.5' }, { minDaysLate: 'x' }, { include: 'guardians' }])(
    'rejects %o with a 400',
    (raw) => { expect(() => parseRankingQuery(raw)).toThrow(BadRequestException); },
  );
});
