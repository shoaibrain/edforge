/**
 * Demo-family seed — the plan, the gate, and the requests.
 *
 * The seed writes to a real tenant, so the parts that decide WHAT to write and
 * WHETHER to write are pure and pinned here: the planner (idempotent, refuses
 * foreign data), the tenant gate (internal-dev only, typed confirmation), and
 * the request shapes (the opening-balance route is @Idempotent and 400s
 * without a UUID key — a failure that would land after the prior invoice was
 * already created).
 *
 * Run via: `npm run test:scripts`
 */

import {
  MARKER,
  OPENING_BALANCE,
  PRIOR_PERIOD,
  CURRENT_PERIOD,
  parseArgs,
  decodeJwtClaims,
  assertDevTenant,
  isoDaysFrom,
  planSeed,
  expectedBalance,
  describe as describeAction,
  readState,
  execute,
  type SeedState,
  type InvoiceState,
  type Args,
} from './finance-seed-demo-family';

const TODAY = '2026-11-10';

function inv(over: Partial<InvoiceState> = {}): InvoiceState {
  return { id: 'inv-1', status: 'issued', notes: null, amountDue: 4100, grandTotal: 4100, ...over };
}

const seededPrior = (over: Partial<InvoiceState> = {}) => inv({ id: 'prior', notes: `${MARKER} prior`, ...over });
const seededCurrent = (over: Partial<InvoiceState> = {}) =>
  inv({ id: 'current', status: 'draft', notes: `${MARKER} current`, ...over });
const seededAccount = (over = {}) => ({
  id: 'acc-1',
  balance: 26650,
  openingBalance: OPENING_BALANCE,
  openingBalanceNote: `${MARKER} — arrears carried over from paper`,
  openingBalanceRemaining: OPENING_BALANCE,
  ...over,
});

// ============================================================================
// planSeed
// ============================================================================

describe('planSeed', () => {
  it('plans the whole family for a student with nothing', () => {
    const actions = planSeed({ invoices: [] }, TODAY);

    expect(actions.map((a) => a.kind)).toEqual([
      'GENERATE_INVOICE',
      'ISSUE_INVOICE',
      'SET_OPENING_BALANCE',
      'GENERATE_INVOICE',
    ]);
  });

  it('generates the prior invoice first, because that is what creates the billing account', () => {
    const [first, , opening] = planSeed({ invoices: [] }, TODAY);

    expect(first).toMatchObject({ kind: 'GENERATE_INVOICE', role: 'prior', billingPeriod: PRIOR_PERIOD });
    // No account yet, so the opening-balance step must resolve it at run time.
    expect(opening).toMatchObject({ kind: 'SET_OPENING_BALANCE', accountId: undefined });
  });

  it('dates the prior invoice in the past, the current one ahead, and the carry-forward before both', () => {
    const actions = planSeed({ invoices: [] }, TODAY);
    const prior = actions.find((a) => a.kind === 'GENERATE_INVOICE' && a.role === 'prior') as any;
    const current = actions.find((a) => a.kind === 'GENERATE_INVOICE' && a.role === 'current') as any;
    const opening = actions.find((a) => a.kind === 'SET_OPENING_BALANCE') as any;

    expect(prior.dueDate < TODAY).toBe(true);
    expect(current.dueDate > TODAY).toBe(true);
    expect(current.billingPeriod).toBe(CURRENT_PERIOD);
    // The API refuses an asOf in the future, and a payment dated before asOf.
    expect(opening.asOf < prior.dueDate).toBe(true);
  });

  it('marks everything it creates, so a re-run can recognise it', () => {
    const actions = planSeed({ invoices: [] }, TODAY);
    for (const a of actions) {
      if (a.kind === 'GENERATE_INVOICE') expect(a.notes).toContain(MARKER);
      if (a.kind === 'SET_OPENING_BALANCE') expect(a.note).toContain(MARKER);
    }
  });

  it('is idempotent — a fully seeded student plans nothing', () => {
    const state: SeedState = { account: seededAccount(), invoices: [seededPrior(), seededCurrent()] };
    expect(planSeed(state, TODAY)).toEqual([]);
  });

  it('resumes after a crash between generating and issuing the prior invoice', () => {
    const state: SeedState = { invoices: [seededPrior({ status: 'draft' })] };

    expect(planSeed(state, TODAY)[0]).toEqual({ kind: 'ISSUE_INVOICE', role: 'prior', invoiceId: 'prior' });
  });

  it('resumes after the opening balance was set but before the current draft', () => {
    const state: SeedState = { account: seededAccount(), invoices: [seededPrior()] };

    expect(planSeed(state, TODAY).map((a) => a.kind)).toEqual(['GENERATE_INVOICE']);
  });

  it('passes the existing account id once one exists', () => {
    const state: SeedState = { account: { id: 'acc-9', balance: 4100 }, invoices: [seededPrior()] };
    const opening = planSeed(state, TODAY).find((a) => a.kind === 'SET_OPENING_BALANCE');

    expect(opening).toMatchObject({ accountId: 'acc-9', amount: OPENING_BALANCE });
  });

  it('re-creates a seeded invoice that someone cancelled, rather than counting it', () => {
    const state: SeedState = { account: seededAccount(), invoices: [seededPrior({ status: 'cancelled' }), seededCurrent()] };

    expect(planSeed(state, TODAY).map((a) => a.kind)).toEqual(['GENERATE_INVOICE', 'ISSUE_INVOICE']);
  });

  it('treats a part-paid seeded prior invoice as done', () => {
    const state: SeedState = {
      account: seededAccount(),
      invoices: [seededPrior({ status: 'partially_paid', amountDue: 100 }), seededCurrent()],
    };
    expect(planSeed(state, TODAY)).toEqual([]);
  });

  describe('refuses data it did not create', () => {
    it('refuses a student who owes on a foreign invoice', () => {
      const state: SeedState = { invoices: [inv({ id: 'x', invoiceNumber: 'INV-77', amountDue: 500 })] };
      expect(() => planSeed(state, TODAY)).toThrow(/INV-77/);
    });

    it('ignores foreign invoices that are paid, cancelled or written off', () => {
      const state: SeedState = {
        invoices: [
          inv({ id: 'a', status: 'paid', amountDue: 0 }),
          inv({ id: 'b', status: 'cancelled', amountDue: 0 }),
          inv({ id: 'c', status: 'written_off', amountDue: 0 }),
        ],
      };
      expect(() => planSeed(state, TODAY)).not.toThrow();
    });

    it('never overwrites an opening balance it did not set', () => {
      const state: SeedState = {
        account: { id: 'acc-1', balance: 6500, openingBalance: 6500, openingBalanceNote: 'BS carry-forward' },
        invoices: [],
      };
      expect(() => planSeed(state, TODAY)).toThrow(/never overwritten/);
    });

    it('refuses a seeded opening balance someone changed, rather than posting a revision', () => {
      const state: SeedState = {
        account: seededAccount({ openingBalance: 20000 }),
        invoices: [seededPrior(), seededCurrent()],
      };
      expect(() => planSeed(state, TODAY)).toThrow(/changed to 20000/);
    });

    it('treats an opening balance of 0 as set, not as absent', () => {
      const state: SeedState = {
        account: { id: 'acc-1', balance: 0, openingBalance: 0, openingBalanceNote: 'revised to zero' },
        invoices: [],
      };
      expect(() => planSeed(state, TODAY)).toThrow(/never overwritten/);
    });
  });
});

describe('expectedBalance', () => {
  it('is the prior invoice plus the carry-forward; the draft adds nothing', () => {
    const state: SeedState = { account: seededAccount(), invoices: [seededPrior(), seededCurrent({ amountDue: 9999 })] };
    expect(expectedBalance(state)).toBe(26650);
  });

  it('uses the REMAINING carry-forward, so a part-paid demo family still verifies', () => {
    const state: SeedState = {
      account: seededAccount({ openingBalanceRemaining: 12550 }),
      invoices: [seededPrior({ status: 'paid', amountDue: 0 })],
    };
    expect(expectedBalance(state)).toBe(12550);
  });
});

// ============================================================================
// The tenant gate
// ============================================================================

describe('assertDevTenant', () => {
  const dev = { name: 'dev-pabson-primary', tenantTag: 'internal-dev' };

  it('allows an internal-dev tenant in dry-run without confirmation', () => {
    expect(() => assertDevTenant(dev, { apply: false })).not.toThrow();
  });

  it('allows a rehearsal tenant', () => {
    expect(() => assertDevTenant({ ...dev, tenantTag: 'internal-dev-rehearsal' }, { apply: false })).not.toThrow();
  });

  it('refuses production, even in dry-run', () => {
    expect(() => assertDevTenant({ ...dev, tenantTag: 'production' }, { apply: false })).toThrow(/'production'/);
  });

  it('refuses a tenant with no tag — absence is not proof of non-production', () => {
    expect(() => assertDevTenant({ name: 'x' }, { apply: false })).toThrow(/no tenantTag/);
  });

  it('refuses a tenant with no METADATA row', () => {
    expect(() => assertDevTenant(undefined, { apply: false })).toThrow(/no identity METADATA/);
  });

  it('requires the typed tenant name to apply', () => {
    expect(() => assertDevTenant(dev, { apply: true, confirm: 'dev-pabson-spare' })).toThrow(/--confirm/);
    expect(() => assertDevTenant(dev, { apply: true, confirm: 'dev-pabson-primary' })).not.toThrow();
  });
});

describe('decodeJwtClaims', () => {
  it('reads the payload without verifying it', () => {
    const payload = Buffer.from(JSON.stringify({ 'custom:tenantId': 't-1' })).toString('base64url');
    expect(decodeJwtClaims(`h.${payload}.s`)).toEqual({ 'custom:tenantId': 't-1' });
  });

  it('rejects something that is not a JWT', () => {
    expect(() => decodeJwtClaims('not-a-jwt')).toThrow(/not a JWT/);
  });
});

// ============================================================================
// CLI
// ============================================================================

describe('parseArgs', () => {
  const base = ['--school', 's', '--student', 'st', '--fee-structures', 'f1, f2', '--academic-year', '2026-2027'];

  it('parses a dry run with defaults', () => {
    expect(parseArgs(base)).toEqual({
      schoolId: 's',
      studentId: 'st',
      feeStructureIds: ['f1', 'f2'],
      academicYear: '2026-2027',
      apply: false,
      confirm: undefined,
      region: 'ap-south-1',
      identityTable: 'edforge-identity-basic',
    });
  });

  it('refuses --apply without --confirm', () => {
    expect(() => parseArgs([...base, '--apply'])).toThrow(/--confirm/);
  });

  it('requires every input it writes with', () => {
    expect(() => parseArgs(base.slice(2))).toThrow(/--school/);
    expect(() => parseArgs(['--school', 's', '--student', 'st', '--academic-year', 'y'])).toThrow(/--fee-structures/);
  });

  it('rejects an empty fee-structure list', () => {
    expect(() => parseArgs(['--school', 's', '--student', 'st', '--fee-structures', ',', '--academic-year', 'y'])).toThrow(
      /at least one/,
    );
  });
});

describe('isoDaysFrom', () => {
  it('crosses month and year boundaries in UTC', () => {
    expect(isoDaysFrom('2026-11-10', -60)).toBe('2026-09-11');
    expect(isoDaysFrom('2026-12-25', 15)).toBe('2027-01-09');
  });
});

describe('describe', () => {
  it('says what each action does in operator terms', () => {
    const lines = planSeed({ invoices: [] }, TODAY).map(describeAction);
    expect(lines[1]).toMatch(/posts its ledger debit/);
    expect(lines[2]).toMatch(new RegExp(`opening balance ${OPENING_BALANCE}`));
  });
});

// ============================================================================
// The requests
// ============================================================================

describe('execute and readState', () => {
  const args: Args = {
    schoolId: 's1',
    studentId: 'st1',
    feeStructureIds: ['f1'],
    academicYear: '2026-2027',
    apply: true,
    confirm: 'dev',
    region: 'r',
    identityTable: 't',
  };

  function fakeHttp(responses: Record<string, unknown> = {}) {
    const calls: Array<{ method: string; path: string; body?: any; headers?: Record<string, string> }> = [];
    const http = jest.fn(async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
      calls.push({ method, path, body, headers });
      const key = Object.keys(responses).find((k) => `${method} ${path}`.startsWith(k));
      return key ? responses[key] : undefined;
    });
    return { http: http as any, calls };
  }

  it('generates through the operator route, as a draft — never autoIssue', async () => {
    const { http, calls } = fakeHttp({ 'POST /finance/schools/s1/invoices': { id: 'new-prior' } });
    const created: { priorId?: string } = {};
    const [generate] = planSeed({ invoices: [] }, TODAY);

    await execute(http, args, generate, created);

    expect(calls[0]).toMatchObject({ method: 'POST', path: '/finance/schools/s1/invoices' });
    expect(calls[0].body).toMatchObject({ studentId: 'st1', feeStructureIds: ['f1'], billingPeriod: PRIOR_PERIOD });
    expect(calls[0].body).not.toHaveProperty('autoIssue');
    expect(calls[0].headers?.['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.priorId).toBe('new-prior');
  });

  it('issues the invoice it just generated, through the transactional issue route', async () => {
    const { http, calls } = fakeHttp();
    await execute(http, args, { kind: 'ISSUE_INVOICE', role: 'prior' }, { priorId: 'new-prior' });

    expect(calls[0]).toMatchObject({ method: 'POST', path: '/finance/schools/s1/invoices/new-prior/issue' });
  });

  it('sends a UUID Idempotency-Key with the opening balance — the route 400s without one', async () => {
    const { http, calls } = fakeHttp();
    await execute(http, args, { kind: 'SET_OPENING_BALANCE', accountId: 'acc-1', amount: 22550, asOf: '2026-09-11', note: 'n' }, {});

    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/finance/schools/s1/student-accounts/acc-1/opening-balance' });
    expect(calls[0].body).toEqual({ amount: 22550, asOf: '2026-09-11', note: 'n' });
    expect(calls[0].headers?.['Idempotency-Key']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('resolves the account the prior invoice just created', async () => {
    const { http, calls } = fakeHttp({
      'GET /finance/schools/s1/student-accounts?studentId=st1': { items: [{ id: 'acc-new', balance: 4100 }] },
      'GET /finance/schools/s1/invoices': { items: [], hasMore: false },
    });
    await execute(http, args, { kind: 'SET_OPENING_BALANCE', amount: 1, asOf: '2026-09-11', note: 'n' }, {});

    expect(calls.at(-1)?.path).toBe('/finance/schools/s1/student-accounts/acc-new/opening-balance');
  });

  it('reads every page of the student invoices', async () => {
    let page = 0;
    const http = jest.fn(async (_m: string, path: string) => {
      if (path.includes('student-accounts')) return { items: [] };
      page += 1;
      return page === 1
        ? { items: [inv({ id: 'a' })], lastEvaluatedKey: 'k1', hasMore: true }
        : { items: [inv({ id: 'b' })], hasMore: false };
    }) as any;

    const state = await readState(http, args);

    expect(state.invoices.map((i) => i.id)).toEqual(['a', 'b']);
    expect(http.mock.calls[2][1]).toContain('cursor=k1');
  });
});
