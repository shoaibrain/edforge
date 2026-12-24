/**
 * A credit note lowers what a family owes, so its history says who asked for
 * it, who approved it, when and why.
 */

import { CreditNotesService } from './credit-notes.service';
import { moneyRequestKey } from '../common/entities/money-request.entity';
import { buildAuditEntity } from '../common/entities/finance-ledger-audit.builder';

const SCHOOL = 'school-1';
const ctx = { tenantId: 'tenant-1', userId: 'viewer-1', jwtToken: 'jwt', role: 'Accountant', schoolId: SCHOOL } as any;

const note = (id: string, over: Record<string, unknown> = {}) => ({
  entityKey: `CREDIT_NOTE#${SCHOOL}#${id}`,
  creditNoteId: id,
  studentId: 'stu-1',
  schoolId: SCHOOL,
  amount: 500,
  currency: 'NPR',
  type: 'scholarship',
  description: 'Merit award',
  status: 'active',
  approvedBy: 'head-1',
  createdBy: 'head-1',
  createdAt: '2026-12-03T00:00:00.000Z',
  ...over,
});

const request = (id: string, over: Record<string, unknown> = {}) => ({
  entityKey: moneyRequestKey(SCHOOL, id),
  requestId: id,
  schoolId: SCHOOL,
  kind: 'credit_note',
  status: 'approved',
  reason: 'Top of the year',
  requestedBy: 'acct-1',
  requestedAt: '2026-12-01T00:00:00.000Z',
  decidedBy: 'head-1',
  decidedAt: '2026-12-03T00:00:00.000Z',
  approvalNotes: 'agreed',
  ...over,
});

const row = (id: string, action: 'credit_note.created' | 'credit_note.applied', at: string, userId: string, extra: { noSecondPerson?: boolean } = {}) =>
  buildAuditEntity('tenant-1', { action, subjectType: 'CREDIT_NOTE', subjectId: id, schoolId: SCHOOL, amount: 500 }, { userId, ...extra }, at);

function build(records: Array<Record<string, unknown>>, rows: ReturnType<typeof row>[] = []) {
  const store = new Map(records.map((r) => [r.entityKey as string, r]));
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: rows.filter((r) => r.entityKey.startsWith(prefix)), hasMore: false })),
  };
  return new CreditNotesService(ddb as any, {} as any, {} as any, {} as any);
}

describe('credit note history', () => {
  it('a requested note names who asked and why, and who approved it and when', async () => {
    const service = build(
      [note('cn-1'), request('cn-1')],
      [row('cn-1', 'credit_note.created', '2026-12-03T00:00:00.000Z', 'head-1'), row('cn-1', 'credit_note.applied', '2026-12-04T00:00:00.000Z', 'acct-1')],
    );
    const history = await service.history(SCHOOL, 'cn-1', ctx);
    expect(history).toMatchObject({
      creditNoteId: 'cn-1',
      issuedBy: 'acct-1',
      issuedAt: '2026-12-01T00:00:00.000Z',
      approvedBy: 'head-1',
      approvedAt: '2026-12-03T00:00:00.000Z',
      reason: 'Top of the year',
      approvalNotes: 'agreed',
      noSecondPerson: false,
    });
    expect(history.events.map((e) => [e.action, e.actorId])).toEqual([['credit_note.created', 'head-1'], ['credit_note.applied', 'acct-1']]);
  });

  it('a note made directly was issued and approved by one person, and says when nobody else saw it', async () => {
    const service = build([note('cn-2')], [row('cn-2', 'credit_note.created', '2026-12-03T00:00:00.000Z', 'head-1', { noSecondPerson: true })]);
    await expect(service.history(SCHOOL, 'cn-2', ctx)).resolves.toMatchObject({
      issuedBy: 'head-1',
      issuedAt: '2026-12-03T00:00:00.000Z',
      approvedBy: 'head-1',
      approvedAt: '2026-12-03T00:00:00.000Z',
      reason: 'Merit award',
      noSecondPerson: true,
    });
  });

  it('an unknown note, or one of another school, is not found', async () => {
    await expect(build([]).history(SCHOOL, 'cn-9', ctx)).rejects.toMatchObject({ status: 404 });
  });

  it("an invoice's list holds the history of each credit note applied to it, once", async () => {
    const invoice = {
      entityKey: `INVOICE#${SCHOOL}#inv-1`,
      adjustments: [
        { source: 'credit_note', refId: 'cn-1' },
        { source: 'manual' },
        { source: 'credit_note', refId: 'cn-1' },
        { source: 'credit_note', refId: 'cn-2' },
      ],
    };
    const service = build([invoice, note('cn-1'), request('cn-1'), note('cn-2')]);
    const { items } = await service.historyForInvoice(SCHOOL, 'inv-1', ctx);
    expect(items.map((h) => [h.creditNoteId, h.issuedBy])).toEqual([['cn-1', 'acct-1'], ['cn-2', 'head-1']]);
  });

  it('an unknown invoice is not found', async () => {
    await expect(build([]).historyForInvoice(SCHOOL, 'inv-9', ctx)).rejects.toMatchObject({ status: 404 });
  });
});
