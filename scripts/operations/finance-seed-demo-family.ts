/// <reference types="node" />
/**
 * Seed the billing demo family on an internal-dev tenant.
 *
 * Every later sprint of docs/finance/billing-collection-sprint-plan.md demos
 * the same family: a student carried over from paper with 22,550 of arrears,
 * one unpaid prior-month invoice, and one current-month draft. This builds
 * that state reproducibly instead of by hand.
 *
 * It writes THROUGH THE API, never to DynamoDB. The ledger, the account
 * balance and the opening-balance counter are kept in step by the service's
 * own transactions; a seed that wrote rows directly would have to reproduce
 * those invariants by hand, and a subtly wrong seed would fail the very
 * reconciliation (finance-balance-reconciliation.ts) the demo relies on. The
 * prior invoice is issued with `POST …/invoices/:id/issue` — the operator
 * path, one transaction — not `autoIssue`, which saves the invoice and posts
 * its ledger debit as two separate writes.
 *
 * Guardrails, per docs/dev-tenant-system/SPRINT-PLAN.md §5:
 *   - Dry-run by default; `--apply` executes.
 *   - Tag-gated: the tenant the JWT belongs to — which is where every write
 *     lands — must carry `tenantTag` internal-dev or internal-dev-rehearsal.
 *     Read from identity METADATA, the record the deprovisioner gates on.
 *     Production, or a missing tag, is refused in dry-run as well.
 *   - `--apply` needs `--confirm <tenant name>`, typed, matching METADATA.
 *   - Only a clean student is seeded: an opening balance or an unpaid invoice
 *     this script did not create is refused, never overwritten.
 *
 * Idempotent: everything it creates carries a marker, and a second run plans
 * nothing.
 *
 * Usage (run where AWS credentials and a dev-tenant TenantAdmin JWT exist):
 *   export EDFORGE_API_BASE=<api gateway invoke url>     # never committed
 *   export EDFORGE_JWT=<TenantAdmin id token>            # never a CLI arg
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-seed-demo-family.ts \
 *     --school <schoolId> --student <studentId> \
 *     --fee-structures <id>[,<id>…] --academic-year <year> \
 *     [--apply --confirm <tenant name>] [--region ap-south-1] \
 *     [--identity-table edforge-identity-basic]
 */

import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';

export const MARKER = 'seed:demo-family v1';
export const OPENING_BALANCE = 22550;
export const PRIOR_PERIOD = 'Ashoj';
export const CURRENT_PERIOD = 'Kartik';

const DEV_TAGS = new Set(['internal-dev', 'internal-dev-rehearsal']);
/** Statuses whose invoices no longer change what the family owes. */
const SETTLED = new Set(['paid', 'cancelled', 'written_off']);

export interface Args {
  schoolId: string;
  studentId: string;
  feeStructureIds: string[];
  academicYear: string;
  apply: boolean;
  confirm?: string;
  region: string;
  identityTable: string;
}

export interface AccountState {
  id: string;
  balance: number;
  openingBalance?: number | null;
  openingBalanceNote?: string | null;
  /** Server-computed: openingBalance − openingBalanceSettled. */
  openingBalanceRemaining?: number | null;
}

export interface InvoiceState {
  id: string;
  status: string;
  notes?: string | null;
  amountDue: number;
  grandTotal: number;
  invoiceNumber?: string;
}

export interface SeedState {
  account?: AccountState;
  invoices: InvoiceState[];
}

export type Action =
  | { kind: 'GENERATE_INVOICE'; role: 'prior' | 'current'; billingPeriod: string; dueDate: string; notes: string }
  | { kind: 'ISSUE_INVOICE'; role: 'prior'; invoiceId?: string }
  | { kind: 'SET_OPENING_BALANCE'; accountId?: string; amount: number; asOf: string; note: string };

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const required = (flag: string): string => {
    const v = get(flag);
    if (!v) throw new Error(`Missing required arg: ${flag}`);
    return v;
  };
  const apply = argv.includes('--apply');
  const confirm = get('--confirm');
  if (apply && !confirm) throw new Error('--apply needs --confirm <tenant name>');
  const feeStructureIds = required('--fee-structures').split(',').map((s) => s.trim()).filter(Boolean);
  if (feeStructureIds.length === 0) throw new Error('--fee-structures needs at least one id');
  return {
    schoolId: required('--school'),
    studentId: required('--student'),
    feeStructureIds,
    academicYear: required('--academic-year'),
    apply,
    confirm,
    region: get('--region') ?? 'ap-south-1',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
  };
}

/** Claims only — the API verifies the signature; this just learns the tenant. */
export function decodeJwtClaims(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('EDFORGE_JWT is not a JWT');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

export function assertDevTenant(
  metadata: { name?: string; tenantTag?: string } | undefined,
  args: Pick<Args, 'apply' | 'confirm'>,
): void {
  if (!metadata) throw new Error('Refusing: the JWT tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: tenant has no tenantTag — cannot prove it is not production');
  if (!DEV_TAGS.has(metadata.tenantTag)) {
    throw new Error(`Refusing: tenantTag is '${metadata.tenantTag}'; only internal-dev tenants can be seeded`);
  }
  if (args.apply && args.confirm !== metadata.name) {
    throw new Error(`Refusing --apply: --confirm must be the tenant name exactly ('${metadata.name}')`);
  }
}

export function isoDaysFrom(today: string, days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Everything still to do, in order, given what already exists.
 *
 * Order matters: the prior invoice is generated first because generating an
 * invoice creates the student's billing account, and the opening balance can
 * only be set on an existing account. The current invoice stays a draft — it
 * is what the Sprint 3 demo issues.
 */
export function planSeed(state: SeedState, today: string): Action[] {
  const ours = (role: 'prior' | 'current') => `${MARKER} ${role}`;
  const find = (role: 'prior' | 'current') =>
    state.invoices.find((i) => (i.notes ?? '').includes(ours(role)) && !['cancelled', 'written_off'].includes(i.status));

  const foreignOwed = state.invoices.filter(
    (i) => !(i.notes ?? '').includes(MARKER) && !SETTLED.has(i.status) && i.amountDue > 0,
  );
  if (foreignOwed.length > 0) {
    throw new Error(
      `Refusing: the student owes on ${foreignOwed.length} invoice(s) this seed did not create ` +
        `(${foreignOwed.map((i) => i.invoiceNumber ?? i.id).join(', ')}); choose a clean student so the demo's numbers are exact`,
    );
  }

  const opening = state.account?.openingBalance;
  if (opening !== undefined && opening !== null) {
    const seeded = (state.account?.openingBalanceNote ?? '').includes(MARKER);
    if (!seeded) {
      throw new Error('Refusing: the student already has an opening balance this seed did not set — it is never overwritten');
    }
    if (opening !== OPENING_BALANCE) {
      throw new Error(
        `Refusing: the seeded opening balance has been changed to ${opening} (seed sets ${OPENING_BALANCE}); ` +
          'resolve it by hand rather than letting the seed post a revision',
      );
    }
  }

  const actions: Action[] = [];
  const prior = find('prior');
  if (!prior) {
    actions.push({ kind: 'GENERATE_INVOICE', role: 'prior', billingPeriod: PRIOR_PERIOD, dueDate: isoDaysFrom(today, -20), notes: ours('prior') });
    actions.push({ kind: 'ISSUE_INVOICE', role: 'prior' });
  } else if (prior.status === 'draft') {
    actions.push({ kind: 'ISSUE_INVOICE', role: 'prior', invoiceId: prior.id });
  }

  if (opening === undefined || opening === null) {
    actions.push({
      kind: 'SET_OPENING_BALANCE',
      accountId: state.account?.id,
      amount: OPENING_BALANCE,
      asOf: isoDaysFrom(today, -60),
      note: `${MARKER} — arrears carried over from paper`,
    });
  }

  if (!find('current')) {
    actions.push({ kind: 'GENERATE_INVOICE', role: 'current', billingPeriod: CURRENT_PERIOD, dueDate: isoDaysFrom(today, 15), notes: ours('current') });
  }
  return actions;
}

/**
 * What the account must read once the seed has run: the prior invoice's
 * outstanding amount plus whatever of the carry-forward is still unpaid. The
 * draft adds nothing — drafts post no ledger debit. Uses the REMAINING opening
 * balance, so a family whose arrears were part-paid in an earlier demo still
 * verifies.
 */
export function expectedBalance(state: SeedState): number {
  const prior = state.invoices.find(
    (i) => (i.notes ?? '').includes(`${MARKER} prior`) && !['draft', 'cancelled', 'written_off'].includes(i.status),
  );
  const openingLeft = state.account?.openingBalanceRemaining ?? state.account?.openingBalance ?? 0;
  return Math.round(((prior?.amountDue ?? 0) + openingLeft) * 100) / 100;
}

export function describe(a: Action): string {
  switch (a.kind) {
    case 'GENERATE_INVOICE':
      return `generate ${a.role} invoice (${a.billingPeriod}, due ${a.dueDate}) as a draft`;
    case 'ISSUE_INVOICE':
      return `issue the prior invoice${a.invoiceId ? ` ${a.invoiceId}` : ''} — posts its ledger debit`;
    case 'SET_OPENING_BALANCE':
      return `set opening balance ${a.amount} as of ${a.asOf}`;
  }
}

// ---------------------------------------------------------------------------
// IO
// ---------------------------------------------------------------------------

export type Http = <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>;

function httpClient(base: string, jwt: string): Http {
  return async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
    const res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  };
}

export async function readState(http: Http, args: Pick<Args, 'schoolId' | 'studentId'>): Promise<SeedState> {
  const s = `/finance/schools/${args.schoolId}`;
  const accounts = await http<{ items: AccountState[] }>('GET', `${s}/student-accounts?studentId=${args.studentId}`);
  const invoices: InvoiceState[] = [];
  let cursor: string | undefined;
  do {
    const page = await http<{ items: InvoiceState[]; lastEvaluatedKey?: string; hasMore: boolean }>(
      'GET',
      `${s}/invoices?studentId=${args.studentId}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    invoices.push(...page.items);
    cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
  } while (cursor);
  return { account: accounts.items[0], invoices };
}

export async function execute(http: Http, args: Args, action: Action, created: { priorId?: string }): Promise<void> {
  const s = `/finance/schools/${args.schoolId}`;
  switch (action.kind) {
    case 'GENERATE_INVOICE': {
      const inv = await http<{ id: string }>('POST', `${s}/invoices`, {
        studentId: args.studentId,
        academicYear: args.academicYear,
        billingPeriod: action.billingPeriod,
        feeStructureIds: args.feeStructureIds,
        dueDate: action.dueDate,
        notes: action.notes,
      }, { 'Idempotency-Key': randomUUID() });
      if (action.role === 'prior') created.priorId = inv.id;
      return;
    }
    case 'ISSUE_INVOICE': {
      const id = action.invoiceId ?? created.priorId;
      if (!id) throw new Error('No prior invoice id to issue');
      await http('POST', `${s}/invoices/${id}/issue`);
      return;
    }
    case 'SET_OPENING_BALANCE': {
      const accountId = action.accountId ?? (await readState(http, args)).account?.id;
      if (!accountId) throw new Error('The billing account does not exist after generating the prior invoice');
      // The route is @Idempotent() and REQUIRES a UUID key — without one it
      // 400s, after the prior invoice has already been created. A fresh key per
      // call is enough: planSeed, not the key, is what stops a re-run from
      // setting the balance twice.
      await http(
        'PUT',
        `${s}/student-accounts/${accountId}/opening-balance`,
        { amount: action.amount, asOf: action.asOf, note: action.note },
        { 'Idempotency-Key': randomUUID() },
      );
      return;
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const base = process.env.EDFORGE_API_BASE;
  const jwt = process.env.EDFORGE_JWT;
  if (!base || !jwt) throw new Error('Set EDFORGE_API_BASE and EDFORGE_JWT in the environment');

  const tenantId = decodeJwtClaims(jwt)['custom:tenantId'];
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('The JWT carries no custom:tenantId claim');

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId, entityKey: 'METADATA' } }));
  assertDevTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  process.stderr.write(`[seed-demo-family] tenant '${meta.Item?.name}' tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);

  const http = httpClient(base, jwt);
  const today = new Date().toISOString().slice(0, 10);
  const actions = planSeed(await readState(http, args), today);

  if (actions.length === 0) {
    process.stderr.write('[seed-demo-family] already seeded — nothing to do\n');
  }
  for (const a of actions) process.stderr.write(`  - ${describe(a)}\n`);
  if (!args.apply) {
    if (actions.length) process.stderr.write('[seed-demo-family] dry run — add --apply --confirm <tenant name> to execute\n');
    return;
  }

  if (actions.length === 0) return;

  const created: { priorId?: string } = {};
  for (const a of actions) await execute(http, args, a, created);

  const after = await readState(http, args);
  if (planSeed(after, today).length !== 0) throw new Error('Seed incomplete: a second plan still has work to do');
  const expected = expectedBalance(after);
  if (!after.account || Math.abs(after.account.balance - expected) > 0.005) {
    throw new Error(`Seeded, but account balance is ${after.account?.balance}; expected ${expected}`);
  }
  process.stderr.write(`[seed-demo-family] done — account balance ${after.account.balance} (opening ${OPENING_BALANCE} + prior invoice)\n`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[seed-demo-family] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
