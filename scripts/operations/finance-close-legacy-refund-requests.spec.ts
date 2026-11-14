/**
 * FIN-7.2 review — closing pre-7.2 refund requests by claiming one untagged
 * refund each. Run via: `npm run test:scripts`
 */

import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import {
  ACTOR,
  applyOne,
  buildClaimTransaction,
  findClaimableRefund,
  parseArgs,
  planCloses,
  run,
  type PaymentRow,
  type RequestRow,
} from './finance-close-legacy-refund-requests';

const T = 'tenant-1';
const S = 'school-1';

const payment = (refunds: PaymentRow['refunds'], over: Partial<PaymentRow> = {}): PaymentRow => ({
  tenantId: T, entityKey: `PAYMENT#${S}#pay-1`, entityType: 'PAYMENT', paymentId: 'pay-1', schoolId: S, version: 3, refunds, ...over,
});
const request = (id: string, amount: number, over: Partial<RequestRow> = {}): RequestRow => ({
  tenantId: T, entityKey: `REFUND#${S}#${id}`, entityType: 'REFUND_REQUEST', refundId: id, paymentId: 'pay-1', invoiceId: 'inv-1',
  studentId: 'stu-1', schoolId: S, amount, status: 'approved', requestedAt: `2026-10-0${id.slice(-1)}T00:00:00Z`, version: 2, ...over,
});
const refund = (id: string, amount: number, over: Record<string, unknown> = {}) => ({ id, amount, status: 'completed', ...over });

describe('parseArgs', () => {
  it('is tenant-scoped and dry-run by default', () => {
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', T])).toMatchObject({ tenant: T, apply: false });
    expect(() => parseArgs(['--table', 't', '--region', 'r', '--all-tenants'])).toThrow(/tenant-scoped/);
    expect(() => parseArgs(['--table', 't', '--region', 'r'])).toThrow();
  });
});

describe('findClaimableRefund', () => {
  it('the smallest completed untagged refund that covers the amount', () => {
    const p = payment([refund('a', 3000), refund('b', 500), refund('c', 1000), refund('d', 1000, { status: 'failed' }), refund('e', 1000, { refundRequestId: 'x' })]);
    expect(findClaimableRefund(p, 1000)).toMatchObject({ index: 2, refund: { id: 'c' } });
    expect(findClaimableRefund(p, 1000, new Set(['c']))).toMatchObject({ refund: { id: 'a' } });
    expect(findClaimableRefund(p, 3000.01)).toBeNull();
  });
});

describe('planCloses', () => {
  it('oldest open request first; one refund closes one request; closed and pending requests are ignored', () => {
    const payments = new Map([[`PAYMENT#${S}#pay-1`, payment([refund('r1', 1000)])]]);
    const plan = planCloses(
      [request('req2', 1000), request('req1', 1000), request('req3', 1000, { status: 'completed' }), request('req4', 10, { status: 'pending_approval' })],
      payments,
    );
    expect(plan.map(p => [p.request.refundId, p.claim?.refund.id ?? null])).toEqual([['req1', 'r1'], ['req2', null]]);
  });

  it('a request whose payment is not found is reported', () => {
    expect(planCloses([request('req1', 10)], new Map())[0]).toMatchObject({ paymentFound: false, claim: null });
  });
});

describe('buildClaimTransaction', () => {
  it('tags the refund under the payment version, completes the request under its version, and writes an audit row', () => {
    const p = payment([refund('r0', 50), refund('r1', 1000)]);
    const tx = buildClaimTransaction('tbl', request('req1', 1000), p, { refund: p.refunds![1], index: 1 }, '2026-11-14T00:00:00Z', 'audit-1');
    const [pay, req, audit] = tx.TransactItems as any[];
    expect(pay.Update.ConditionExpression).toBe(
      '#v = :paymentVersion AND refunds[1].id = :claimedRefundId AND attribute_not_exists(refunds[1].refundRequestId)',
    );
    expect(pay.Update.ExpressionAttributeValues).toMatchObject({ ':requestId': 'req1', ':paymentVersion': 3, ':claimedRefundId': 'r1' });
    expect(req.Update.ExpressionAttributeValues).toMatchObject({
      ':completed': 'completed', ':claimedRefundId': 'r1', ':requestVersion': 2, ':expectedStatus': 'approved',
      ':gsi1sk': 'REFUND#completed#2026-10-01T00:00:00Z',
    });
    expect(audit.Put.Item).toMatchObject({
      entityKey: 'AUDIT#FIN#REFUND_REQUEST#req1#2026-11-14T00:00:00Z#audit-1',
      entityType: 'FINANCE_AUDIT', action: 'refund_request.completed', actorId: ACTOR, amount: 1000,
      refs: { paymentId: 'pay-1', invoiceId: 'inv-1', refundId: 'r1' },
      gsi1pk: `TENANT#${T}#SCHOOL#${S}`, gsi2pk: `TENANT#${T}#STUDENT#stu-1`,
    });
    expect(audit.Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
  });
});

function fakeDoc(rows: Record<string, any>, opts: { cancel?: boolean } = {}) {
  const sent: any[] = [];
  const send = jest.fn(async (cmd: any) => {
    sent.push(cmd);
    if (cmd instanceof QueryCommand) return { Items: Object.values(rows) };
    if (cmd instanceof GetCommand) return { Item: rows[cmd.input.Key!.entityKey as string] };
    if (cmd instanceof TransactWriteCommand) {
      if (opts.cancel) throw Object.assign(new Error('x'), { name: 'TransactionCanceledException' });
      return {};
    }
    throw new Error('unexpected command');
  });
  return { doc: { send } as any, sent };
}

describe('run', () => {
  const rows = () => ({
    [`PAYMENT#${S}#pay-1`]: payment([refund('r1', 1000)]),
    [`REFUND#${S}#req1`]: request('req1', 1000),
    [`REFUND#${S}#req2`]: request('req2', 5000),
  });
  const args = (extra: string[] = []) => parseArgs(['--table', 'tbl', '--region', 'r', '--tenant', T, ...extra]);

  it('a dry run lists what it would close and writes nothing', async () => {
    const { doc, sent } = fakeDoc(rows());
    const lines: string[] = [];
    const { counts } = await run(doc, args(), (l) => lines.push(l));
    expect(counts).toMatchObject({ would_close: 1, no_covering_refund: 1, closed: 0 });
    expect(sent.some(c => c instanceof TransactWriteCommand)).toBe(false);
    expect(lines[1]).toBe(`${T},${S},req1,pay-1,1000,approved,r1,1000,would_close`);
  });

  it('--apply closes it, re-reading the rows first', async () => {
    const { doc, sent } = fakeDoc(rows());
    const { counts } = await run(doc, args(['--apply']), () => undefined);
    expect(counts).toMatchObject({ closed: 1, no_covering_refund: 1 });
    expect(sent.filter(c => c instanceof TransactWriteCommand)).toHaveLength(1);
  });

  it('a row changed since the read is skipped, not overwritten', async () => {
    const { doc } = fakeDoc(rows(), { cancel: true });
    await expect(applyOne(doc, 'tbl', request('req1', 1000))).resolves.toBe('skipped_changed');
    const done = { ...rows(), [`REFUND#${S}#req1`]: request('req1', 1000, { status: 'completed' }) };
    await expect(applyOne(fakeDoc(done).doc, 'tbl', request('req1', 1000))).resolves.toBe('skipped_changed');
  });

  it('--limit caps the closes', async () => {
    const two = { ...rows(), [`PAYMENT#${S}#pay-1`]: payment([refund('r1', 1000), refund('r2', 5000)]) };
    const { counts } = await run(fakeDoc(two).doc, args(['--apply', '--limit', '1']), () => undefined);
    expect(counts).toMatchObject({ closed: 1, not_attempted_limit: 1 });
  });
});
