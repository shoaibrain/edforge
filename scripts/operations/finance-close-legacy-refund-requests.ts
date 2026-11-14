/// <reference types="node" />
/**
 * FIN-7.2 review — close refund requests whose money was returned by a refund
 * made without them (every request refunded before FIN-7.2).
 *
 * Since FIN-7.2 a refund made from a request carries its `refundRequestId`
 * and completes the request in the same write. An older request stays
 * `approved` / `processing` with its payment already refunded. Left open, its
 * old approval could be reused. This closes it the way
 * `POST /refunds/:id/complete` does (`refunds/refund-claim.ts`): it claims
 * ONE completed refund on the payment with no `refundRequestId` whose amount
 * covers the request (the smallest such), tags that refund with the
 * request's id and completes the request, with its `refund_request.completed`
 * audit row, in one TransactWrite. A refund closes at most one request
 * (#536). A request no refund covers is reported (`no_covering_refund`) and
 * left alone.
 *
 * Run it for a tenant BEFORE that tenant's refund approval setting is
 * switched on. Tenant-scoped only: --tenant is required.
 *
 * Usage (dry run — the default; writes nothing):
 *   npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-close-legacy-refund-requests.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId>
 *
 * Flags: --apply (write), --limit N (at most N closes).
 *
 * Output: a CSV of the open requests on stdout (with the outcome), a summary
 * on stderr. It carries tenant and payment identifiers: tee it to a private
 * path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys} and never
 * commit it. Exit 0 = done (or dry run), 1 = runtime failure.
 */

import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { parseArgs as parseBackfillArgs, type Args } from './finance-backfill-billing-period-key';

export const ACTOR = 'script:finance-close-legacy-refund-requests';

export interface RefundRow {
  id: string;
  amount: number;
  status: string;
  refundRequestId?: string;
}

export interface PaymentRow {
  tenantId: string;
  entityKey: string;
  entityType: 'PAYMENT';
  paymentId: string;
  schoolId: string;
  version: number;
  refunds?: RefundRow[];
}

export interface RequestRow {
  tenantId: string;
  entityKey: string;
  entityType: 'REFUND_REQUEST';
  refundId: string;
  paymentId: string;
  invoiceId?: string;
  studentId?: string;
  schoolId: string;
  amount: number;
  status: string;
  requestedAt: string;
  version: number;
}

export function parseArgs(argv: string[]): Args {
  if (argv.includes('--all-tenants')) throw new Error('This script is tenant-scoped: pass --tenant <id>');
  return parseBackfillArgs(argv);
}

const paisa = (n: number): number => Math.round(n * 100);

/** Same rule as `findClaimableRefund` in the finance service. */
export function findClaimableRefund(
  payment: Pick<PaymentRow, 'refunds'>,
  amount: number,
  alreadyClaimed: ReadonlySet<string> = new Set(),
): { refund: RefundRow; index: number } | null {
  const covering = (payment.refunds ?? [])
    .map((refund, index) => ({ refund, index }))
    .filter(({ refund }) =>
      refund.status === 'completed'
      && !refund.refundRequestId
      && !alreadyClaimed.has(refund.id)
      && paisa(refund.amount) >= paisa(amount))
    .sort((a, b) => paisa(a.refund.amount) - paisa(b.refund.amount) || a.index - b.index);
  return covering[0] ?? null;
}

export const isOpen = (r: Pick<RequestRow, 'status'>): boolean => r.status === 'approved' || r.status === 'processing';

export interface PlannedClose {
  request: RequestRow;
  claim: { refund: RefundRow; index: number } | null;
  paymentFound: boolean;
}

/** Oldest request first; a refund planned for one request is not offered to the next. */
export function planCloses(requests: RequestRow[], payments: Map<string, PaymentRow>): PlannedClose[] {
  const claimed = new Set<string>();
  return requests
    .filter(isOpen)
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .map((request) => {
      const payment = payments.get(paymentKey(request));
      const claim = payment ? findClaimableRefund(payment, request.amount, claimed) : null;
      if (claim) claimed.add(claim.refund.id);
      return { request, claim, paymentFound: Boolean(payment) };
    });
}

export const paymentKey = (r: Pick<RequestRow, 'schoolId' | 'paymentId'>): string => `PAYMENT#${r.schoolId}#${r.paymentId}`;

export function buildClaimTransaction(
  table: string,
  request: RequestRow,
  payment: PaymentRow,
  claim: { refund: RefundRow; index: number },
  now: string = new Date().toISOString(),
  auditId: string = randomUUID(),
): ConstructorParameters<typeof TransactWriteCommand>[0] {
  const path = `refunds[${claim.index}]`;
  return {
    TransactItems: [
      {
        Update: {
          TableName: table,
          Key: { tenantId: payment.tenantId, entityKey: payment.entityKey },
          UpdateExpression: `SET ${path}.refundRequestId = :requestId, updatedAt = :now, #v = #v + :one`,
          ConditionExpression:
            `#v = :paymentVersion AND ${path}.id = :claimedRefundId AND attribute_not_exists(${path}.refundRequestId)`,
          ExpressionAttributeNames: { '#v': 'version' },
          ExpressionAttributeValues: {
            ':requestId': request.refundId,
            ':now': now,
            ':one': 1,
            ':paymentVersion': payment.version,
            ':claimedRefundId': claim.refund.id,
          },
        },
      },
      {
        Update: {
          TableName: table,
          Key: { tenantId: request.tenantId, entityKey: request.entityKey },
          UpdateExpression:
            'SET #s = :completed, processedAt = :now, paymentRefundId = :claimedRefundId, updatedAt = :now, '
            + 'updatedBy = :actor, gsi1sk = :gsi1sk, #v = #v + :one',
          ConditionExpression: '#v = :requestVersion AND #s = :expectedStatus',
          ExpressionAttributeNames: { '#s': 'status', '#v': 'version' },
          ExpressionAttributeValues: {
            ':completed': 'completed',
            ':now': now,
            ':claimedRefundId': claim.refund.id,
            ':actor': ACTOR,
            ':gsi1sk': `REFUND#completed#${request.requestedAt}`,
            ':one': 1,
            ':requestVersion': request.version,
            ':expectedStatus': request.status,
          },
        },
      },
      {
        Put: {
          TableName: table,
          Item: {
            tenantId: request.tenantId,
            entityKey: `AUDIT#FIN#REFUND_REQUEST#${request.refundId}#${now}#${auditId}`,
            entityType: 'FINANCE_AUDIT',
            auditId,
            action: 'refund_request.completed',
            subjectType: 'REFUND_REQUEST',
            subjectId: request.refundId,
            schoolId: request.schoolId,
            ...(request.studentId ? { studentId: request.studentId } : {}),
            actorId: ACTOR,
            reason: 'Closed by the legacy refund-request script (refund made before FIN-7.2)',
            amount: request.amount,
            refs: {
              paymentId: request.paymentId,
              ...(request.invoiceId ? { invoiceId: request.invoiceId } : {}),
              refundId: claim.refund.id,
            },
            before: { status: request.status },
            after: { status: 'completed', claimedRefundAmount: claim.refund.amount },
            occurredAt: now,
            gsi1pk: `TENANT#${request.tenantId}#SCHOOL#${request.schoolId}`,
            gsi1sk: `FINANCE_AUDIT#${now}`,
            ...(request.studentId
              ? { gsi2pk: `TENANT#${request.tenantId}#STUDENT#${request.studentId}`, gsi2sk: `FINANCE_AUDIT#${now}` }
              : {}),
            createdAt: now,
            createdBy: ACTOR,
            updatedAt: now,
            updatedBy: ACTOR,
            version: 1,
          },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
    ],
  };
}

export type Outcome = 'would_close' | 'closed' | 'skipped_changed' | 'no_covering_refund' | 'payment_missing' | 'not_attempted_limit';

/** Re-reads the request and its payment, re-plans the claim, and writes it. */
export async function applyOne(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  table: string,
  planned: RequestRow,
): Promise<Outcome> {
  const get = async <T>(entityKey: string) =>
    (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: planned.tenantId, entityKey } }))).Item as T | undefined;
  const request = await get<RequestRow>(planned.entityKey);
  if (!request || !isOpen(request)) return 'skipped_changed';
  const payment = await get<PaymentRow>(paymentKey(request));
  if (!payment) return 'payment_missing';
  const claim = findClaimableRefund(payment, request.amount);
  if (!claim) return 'no_covering_refund';
  try {
    await doc.send(new TransactWriteCommand(buildClaimTransaction(table, request, payment, claim)));
    return 'closed';
  } catch (err) {
    if ((err as { name?: string })?.name === 'TransactionCanceledException') return 'skipped_changed';
    throw err;
  }
}

const PROJECTION =
  'tenantId, entityKey, entityType, refundId, paymentId, invoiceId, studentId, schoolId, amount, #s, requestedAt, version, refunds';

export async function readRows(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Pick<Args, 'table' | 'tenant'>,
): Promise<{ requests: RequestRow[]; payments: Map<string, PaymentRow> }> {
  const requests: RequestRow[] = [];
  const payments = new Map<string, PaymentRow>();
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: args.table,
      KeyConditionExpression: 'tenantId = :tenant',
      FilterExpression: 'entityType IN (:request, :payment)',
      ProjectionExpression: PROJECTION,
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':tenant': args.tenant, ':request': 'REFUND_REQUEST', ':payment': 'PAYMENT' },
      ExclusiveStartKey: startKey,
    }));
    for (const item of (page.Items ?? []) as Array<RequestRow | PaymentRow>) {
      if (item.entityType === 'REFUND_REQUEST') requests.push(item);
      else if (item.entityType === 'PAYMENT') payments.set(item.entityKey, item);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return { requests, payments };
}

export const CSV_HEADER = 'tenantId,schoolId,refundRequestId,paymentId,requestAmount,status,claimedRefundId,claimedRefundAmount,outcome';

export function toCsv(p: PlannedClose, outcome: Outcome): string {
  const r = p.request;
  return [r.tenantId, r.schoolId, r.refundId, r.paymentId, r.amount, r.status, p.claim?.refund.id ?? '', p.claim?.refund.amount ?? '', outcome].join(',');
}

export async function run(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Args,
  out: (line: string) => void,
): Promise<{ plan: PlannedClose[]; counts: Record<Outcome, number> }> {
  const { requests, payments } = await readRows(doc, args);
  const plan = planCloses(requests, payments);
  const counts: Record<Outcome, number> = {
    would_close: 0, closed: 0, skipped_changed: 0, no_covering_refund: 0, payment_missing: 0, not_attempted_limit: 0,
  };
  out(CSV_HEADER);
  let attempted = 0;
  for (const p of plan) {
    let outcome: Outcome;
    if (!p.paymentFound) outcome = 'payment_missing';
    else if (!p.claim) outcome = 'no_covering_refund';
    else if (!args.apply) outcome = 'would_close';
    else if (attempted >= args.limit) outcome = 'not_attempted_limit';
    else {
      attempted += 1;
      outcome = await applyOne(doc, args.table, p.request);
    }
    counts[outcome] += 1;
    out(toCsv(p, outcome));
  }
  return { plan, counts };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(
    `[close-legacy-refund-requests] table=${args.table} region=${args.region} mode=${args.apply ? 'APPLY' : 'dry-run'}\n`,
  );
  const { plan, counts } = await run(doc, args, (line) => console.log(line));
  process.stderr.write(
    `[close-legacy-refund-requests] open=${plan.length} ` +
      Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') +
      '\n',
  );
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[close-legacy-refund-requests] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
