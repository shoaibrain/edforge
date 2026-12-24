import {
  HttpDriver,
  Rehearsal,
  RehearsalRefusal,
  assertOneTenant,
  assertRehearsalTenant,
  assertRoleClaims,
  assertRunId,
  assertSanitised,
  chequePart,
  familyLegs,
  httpClient,
  localDay,
  newRunId,
  parseArgs,
  renderIndexEntry,
  renderSummary,
  sanitiseDetail,
  scopeBooks,
  stableKey,
  statementErrors,
  statementFigures,
  type StatementView,
  type BooksSnapshot,
  type RehearsalDriver,
  type RehearsalSummary,
} from './finance-term-rehearsal';

const jwt = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

describe('assertRehearsalTenant', () => {
  it('passes an internal-dev tenant whose name was typed', () => {
    expect(() => assertRehearsalTenant({ name: 'dev-tenant', tenantTag: 'internal-dev' }, 'dev-tenant')).not.toThrow();
    expect(() => assertRehearsalTenant({ name: 'r', tenantTag: 'internal-dev-rehearsal' }, 'r')).not.toThrow();
  });

  it.each([
    ['no METADATA row', undefined, 'x', /no identity METADATA/],
    ['no tag', { name: 'x' }, 'x', /no tenantTag/],
    ['production', { name: 'x', tenantTag: 'production' }, 'x', /tagged production/],
    ['another tag', { name: 'x', tenantTag: 'pilot' }, 'x', /only on internal-dev/],
    ['a wrong confirm', { name: 'x', tenantTag: 'internal-dev' }, 'y', /--confirm/],
    ['no confirm', { name: 'x', tenantTag: 'internal-dev' }, undefined, /--confirm/],
  ])('refuses %s', (_what, meta, confirm, message) => {
    expect(() => assertRehearsalTenant(meta as never, confirm)).toThrow(message);
  });
});

describe('assertOneTenant', () => {
  it('returns the one tenant every token names', () => {
    expect(assertOneTenant({ admin: jwt({ 'custom:tenantId': 't1' }), principal: jwt({ 'custom:tenantId': 't1' }), accountant: undefined })).toBe('t1');
  });
  it('refuses tokens from two tenants, or none', () => {
    expect(() => assertOneTenant({ admin: jwt({ 'custom:tenantId': 't1' }), principal: jwt({ 'custom:tenantId': 't2' }) })).toThrow(/different tenants/);
    expect(() => assertOneTenant({})).toThrow(/required/);
    expect(() => assertOneTenant({ admin: jwt({}) })).toThrow(/no tenant claim/);
    expect(() => assertOneTenant({ admin: 'not-a-jwt' })).toThrow(/not a JWT/);
  });
});

describe('run identity', () => {
  it('a new run id has the documented shape', () => {
    const id = newRunId(new Date('2026-11-14T10:00:00Z'), Buffer.from([0xab, 0xcd, 0xef]));
    expect(id).toBe('reh-20261114-abcdef');
    expect(() => assertRunId(id)).not.toThrow();
    expect(() => assertRunId('reh-1')).toThrow();
  });

  it('a stable key is a UUID the idempotency guard accepts, fixed by run and step', () => {
    const k = stableKey('reh-20261114-abcdef', 'cash');
    expect(k).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableKey('reh-20261114-abcdef', 'cash')).toBe(k);
    expect(stableKey('reh-20261114-abcdef', 'cheque')).not.toBe(k);
    expect(stableKey('reh-20261114-abcdee', 'cash')).not.toBe(k);
  });
});

describe('plan amounts', () => {
  it('are whole rupees and never zero', () => {
    expect(chequePart(5200)).toBe(2080);
    expect(chequePart(1)).toBe(1);
    expect(familyLegs(3120, 5200)).toEqual({ a: 3120, b: 2600 });
    expect(familyLegs(10, 1)).toEqual({ a: 10, b: 1 });
  });

  it('the school day follows its time zone', () => {
    expect(localDay('Asia/Kathmandu', new Date('2026-11-14T20:00:00Z'))).toBe('2026-11-15');
    expect(localDay('UTC', new Date('2026-11-14T20:00:00Z'))).toBe('2026-11-14');
  });
});

describe('scopeBooks', () => {
  const books: BooksSnapshot = {
    accounts: [
      { tenantId: 't', accountId: 'a1', schoolId: 's', studentId: 'st1', balance: 0 },
      { tenantId: 't', accountId: 'a2', schoolId: 's', studentId: 'other', balance: 9 },
      { tenantId: 't', accountId: 'a3', schoolId: 's2', studentId: 'st1', balance: 9 },
    ],
    invoices: [
      { tenantId: 't', invoiceId: 'i1', schoolId: 's', studentId: 'st1', status: 'issued', grandTotal: 1, amountPaid: 0, amountDue: 1 },
      { tenantId: 't', invoiceId: 'i2', schoolId: 's', studentId: 'other', status: 'issued', grandTotal: 1, amountPaid: 0, amountDue: 1 },
    ],
    ledger: [
      { tenantId: 't', studentAccountId: 'a1', entryType: 'invoice', debit: 1, credit: 0 },
      { tenantId: 't', studentAccountId: 'a2', entryType: 'invoice', debit: 1, credit: 0 },
    ],
    creditNotes: [
      { tenantId: 't', appliedToInvoices: [{ invoiceId: 'i1', amount: 1 }] },
      { tenantId: 't', appliedToInvoices: [{ invoiceId: 'i2', amount: 1 }] },
    ],
    payments: [
      { tenantId: 't', schoolId: 's', studentId: 'st1', status: 'completed' },
      { tenantId: 't', schoolId: 's', studentId: null, status: 'completed', applications: [{ targetType: 'invoice', amount: 1, studentId: 'st1' }] },
      { tenantId: 't', schoolId: 's', studentId: null, status: 'completed', applications: [{ targetType: 'invoice', amount: 1, invoiceId: 'i1' } as never] },
      { tenantId: 't', schoolId: 's', studentId: 'other', status: 'completed' },
      { tenantId: 't', schoolId: 's2', studentId: 'st1', status: 'completed' },
    ],
  };

  it('keeps the rehearsal students at the school, and nothing else', () => {
    const s = scopeBooks(books, 's', ['st1']);
    expect(s.accounts.map((a) => a.accountId)).toEqual(['a1']);
    expect(s.invoices.map((i) => i.invoiceId)).toEqual(['i1']);
    expect(s.ledger).toHaveLength(1);
    expect(s.creditNotes).toHaveLength(1);
    expect(s.payments).toHaveLength(3);
  });
});

describe('sanitising', () => {
  it.each([
    ['a UUID', 'student 12345678-1234-4234-8234-123456789012'],
    ['an ARN', 'arn:aws:dynamodb:x'],
    ['an email address', 'ops@example.com'],
    ['an account id', 'acct 123456789012'],
    ['a token', 'eyJhbGciOiJIUzI1NiJ9'],
    ['a URL', 'https://api.example'],
  ])('refuses %s', (_what, text) => {
    expect(() => assertSanitised(text)).toThrow();
    expect(sanitiseDetail(text)).toContain('<redacted>');
  });

  it('passes amounts, counts and codes', () => {
    expect(() => assertSanitised('cash 5200.00, 3 invoices, 403 APPROVER_REQUIRED, reh-20261114-abcdef')).not.toThrow();
  });

  const summary: RehearsalSummary = {
    runId: 'reh-20261114-abcdef',
    startedAt: '2026-11-14T00:00:00.000Z',
    students: 3,
    counts: { invoicesIssued: 3 },
    totals: { billed: 15600 },
    steps: [
      { phase: 'Collect', step: 'Cash', status: 'PASS', detail: 'cash 5200.00', violations: 0 },
      { phase: 'Corrections', step: 'Accountant refused', status: 'SKIP', detail: 'no ACCOUNTANT_TOKEN', violations: 0 },
    ],
    result: 'PASS',
  };

  it('renders the summary and an INDEX entry without identifiers', () => {
    expect(renderSummary(summary)).toContain('[PASS] Collect / Cash');
    const entry = renderIndexEntry(summary, '2026-11-14');
    expect(entry).toMatch(/^### 2026-11-14 — Finance term rehearsal .* — Green/);
    expect(entry).toContain('1 passed, 0 failed, 1 skipped (Accountant refused)');
    expect(entry).toContain('billed 15600.00');
  });

  it('refuses to render a summary that carries an identifier', () => {
    expect(() => renderSummary({ ...summary, counts: { 'ops@example.com': 1 } })).toThrow(/email/);
  });
});

describe('httpClient', () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) as unknown as Response;
  const fail = (status: number, body: unknown) => ({ ok: false, status, text: async () => JSON.stringify(body) }) as unknown as Response;

  it('retries a keyed request once after a 5xx, with the same key', async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(fail(503, {})).mockResolvedValueOnce(ok({ id: 'p' }));
    const http = httpClient('https://x/', 'jwt', fetchImpl as never);
    await expect(http('POST', '/a', { amount: 1 }, { 'Idempotency-Key': 'k' })).resolves.toEqual({ id: 'p' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const call of fetchImpl.mock.calls) expect(call[1].headers['Idempotency-Key']).toBe('k');
    expect(fetchImpl.mock.calls[0][0]).toBe('https://x/a');
  });

  it('never retries an unkeyed request', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(fail(503, {}));
    await expect(httpClient('https://x', 'jwt', fetchImpl as never)('POST', '/a', { x: 1 })).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('turns a refusal into status and code, without the body', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(fail(403, { code: 'APPROVER_REQUIRED', message: 'ops@example.com' }));
    const err = await httpClient('https://x', 'jwt', fetchImpl as never)('PATCH', '/a', {}).catch((e) => e);
    expect(err).toBeInstanceOf(RehearsalRefusal);
    expect(err).toMatchObject({ status: 403, code: 'APPROVER_REQUIRED' });
    expect(err.message).not.toContain('@');
  });
});

describe('HttpDriver', () => {
  it('sends the payment key as the Idempotency-Key header and pages invoices', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      if (url.includes('/invoices?') && !url.includes('cursor')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: 'i1' }], hasMore: true, lastEvaluatedKey: 'c1' }) };
      }
      if (url.includes('/invoices?')) return { ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: 'i2' }], hasMore: false }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'p1', amount: 1, status: 'completed' }) };
    });
    const d = new HttpDriver({ base: 'https://x', schoolId: 's', tokens: { admin: 'jwt' }, books: jest.fn(), fetchImpl: fetchImpl as never });
    expect((await d.listInvoices('st')).map((i) => i.id)).toEqual(['i1', 'i2']);
    await d.recordPayment({ gateway: 'cash', amount: 1, invoiceId: 'i1', notes: 'n', idempotencyKey: 'k' });
    const last = fetchImpl.mock.calls.at(-1) as unknown as [string, { headers: Record<string, string> }];
    expect(last[0]).toBe('https://x/finance/schools/s/payments/manual');
    expect(last[1].headers['Idempotency-Key']).toBe('k');
    expect(d.has('admin')).toBe(true);
    expect(d.has('principal')).toBe(false);
  });
});

describe('Rehearsal', () => {
  const opts = {
    runId: 'reh-20261114-abcdef',
    schoolId: 's',
    studentIds: ['a', 'b', 'c'],
    academicYear: '2083',
    academicYearId: 'y',
    today: '2026-11-14',
    log: () => {},
  };

  it('needs three distinct students and a valid run id', () => {
    const driver = {} as RehearsalDriver;
    expect(() => new Rehearsal(driver, { ...opts, studentIds: ['a', 'b'] })).toThrow(/three/);
    expect(() => new Rehearsal(driver, { ...opts, studentIds: ['a', 'a', 'b'] })).toThrow(/distinct/);
    expect(() => new Rehearsal(driver, { ...opts, runId: 'x' })).toThrow(/reh-/);
  });

  it('fails a step whose books do not reconcile, and names the check', async () => {
    const driver = {
      loadBooks: async () => ({
        accounts: [{ tenantId: 't', accountId: 'acc', schoolId: 's', studentId: 'a', balance: 100 }],
        invoices: [],
        ledger: [],
        creditNotes: [],
        payments: [],
      }),
    } as unknown as RehearsalDriver;
    const r = new Rehearsal(driver, opts);
    expect(await r.step('x', async () => 'done')).toBe(false);
    expect(r.summary.result).toBe('FAIL');
    expect(r.summary.steps[0]).toMatchObject({ status: 'FAIL', detail: expect.stringContaining('LEDGER_VS_BALANCE'), violations: expect.any(Number) });
    expect(r.summary.steps[0].violations).toBeGreaterThan(0);
  });

  it('records a skip loudly, without failing the run', () => {
    const lines: string[] = [];
    const r = new Rehearsal({} as RehearsalDriver, { ...opts, log: (l) => lines.push(l) });
    r.skip('Accountant refused', 'no ACCOUNTANT_TOKEN');
    expect(r.summary.result).toBe('PASS');
    expect(lines.join('\n')).toMatch(/SKIPPED/);
  });
});

describe('parseArgs', () => {
  const base = ['--school', 's', '--students', 'a,b,c', '--academic-year', '2083', '--academic-year-id', 'y'];
  it('reads the flags with their defaults', () => {
    expect(parseArgs([...base, '--confirm', 'dev'])).toMatchObject({
      schoolId: 's', studentIds: ['a', 'b', 'c'], confirm: 'dev', financeTable: 'edforge-finance-basic', timeZone: 'Asia/Kathmandu', keepFees: false,
    });
  });
  it('refuses fewer than three students and a malformed run id', () => {
    expect(() => parseArgs(['--school', 's', '--students', 'a,b', '--academic-year', '1', '--academic-year-id', 'y'])).toThrow(/three/);
    expect(() => parseArgs([...base, '--run-id', 'bad'])).toThrow(/reh-/);
  });
});

describe('statementErrors', () => {
  const good: StatementView = {
    previousBalance: 1000,
    periodCharges: 5200 - 500 - 2080,
    periodPayments: 7800 - 2080 - 1000,
    closingBalance: 1000 + (5200 - 500 - 2080) - (7800 - 2080 - 1000),
    grossCharges: 5200,
    adjustments: -500,
    writeOffs: -2080,
    grossReceipts: 7800,
    creditAdjustments: 0,
    voids: -2080,
    refunds: -1000,
    lines: [
      { debit: 5200 - 500 - 2080, credit: 0, balance: 1000 + 2620 },
      { debit: 0, credit: 4720, balance: 1000 + 2620 - 4720 },
    ],
    truncated: false,
  };

  it('passes a statement whose breakdown, lines and closing agree with the account', () => {
    expect(statementErrors(good, -1100)).toEqual([]);
  });

  it('names each broken identity', () => {
    expect(statementErrors({ ...good, writeOffs: -2000 }, -1100)).toEqual([expect.stringContaining('periodCharges')]);
    expect(statementErrors({ ...good, refunds: 0 }, -1100)).toEqual([expect.stringContaining('periodPayments')]);
    expect(statementErrors(good, 0)).toEqual([expect.stringContaining('account balance')]);
    expect(statementErrors({ ...good, truncated: true }, -1100)).toEqual(['the statement is truncated']);
    expect(statementErrors({ ...good, lines: good.lines.slice(0, 1) }, -1100).join()).toMatch(/lines add up/);
  });

  it('refuses a statement without the Sprint 8 breakdown', () => {
    const { voids: _v, ...old } = good;
    expect(statementErrors(old as StatementView, -1100).join()).toMatch(/predates FIN-8.1/);
  });

  it('a regenerated statement must repeat the figures, not the generation time', () => {
    expect(statementFigures({ ...good, generatedAt: 'x' } as never)).toBe(statementFigures({ ...good, generatedAt: 'y' } as never));
    expect(statementFigures({ ...good, closingBalance: 1 })).not.toBe(statementFigures(good));
  });
});

describe('HttpDriver.chargeAdjustmentsEnabled', () => {
  const answer = (code: string) =>
    new HttpDriver({
      base: 'https://x',
      schoolId: 's',
      tokens: { admin: 'jwt' },
      books: jest.fn(),
      fetchImpl: (async () => ({ ok: false, status: 404, text: async () => JSON.stringify({ code }) })) as never,
    });

  it('reads the switch from the 404 code of a note that does not exist', async () => {
    await expect(answer('CHARGE_ADJUSTMENTS_DISABLED').chargeAdjustmentsEnabled()).resolves.toBe(false);
    await expect(answer('CREDIT_NOTE_NOT_FOUND').chargeAdjustmentsEnabled()).resolves.toBe(true);
    await expect(answer('SOMETHING_ELSE').chargeAdjustmentsEnabled()).rejects.toBeInstanceOf(RehearsalRefusal);
  });
});

describe('sanitising AWS error text', () => {
  const samples: Array<[string, string, string[]]> = [
    [
      'an access-denied message',
      'User: arn:aws:sts::123456789012:assumed-role/edforge-finance-abac-role/session-tenant-x is not authorized to perform: dynamodb:Query on resource: arn:aws:dynamodb:ap-south-1:123456789012:table/edforge-finance-basic',
      ['arn:aws', '123456789012', 'edforge-finance-abac-role', 'session-tenant-x', 'table/edforge-finance-basic'],
    ],
    ['an AWS hostname', 'connect ETIMEDOUT dynamodb.ap-south-1.amazonaws.com:443', ['amazonaws.com', 'dynamodb.ap-south-1']],
    ['a user pool id', 'pool ap-south-1_AbC123xYz rejected the token', ['ap-south-1_AbC123xYz']],
    ['a ULID', 'job 01HZX3QK8V9M2N4P6R7S8T9W0Y failed', ['01HZX3QK8V9M2N4P6R7S8T9W0Y']],
    ['a role name without an ARN', 'assumed-role/SomeRole/some-session denied', ['SomeRole', 'some-session']],
    ['a URL with a path', 'GET https://abc.example/finance/x failed', ['abc.example', '/finance/x']],
  ];

  it.each(samples)('redacts %s', (_what, text, secrets) => {
    const out = sanitiseDetail(text);
    for (const secret of secrets) expect(out).not.toContain(secret);
    expect(out).toContain('<redacted>');
    expect(() => assertSanitised(text)).toThrow();
    expect(() => assertSanitised(out)).not.toThrow();
  });

  it('keeps finance codes, amounts and the run id', () => {
    const text = 'POST → 403 APPROVER_REQUIRED; OPENING_BALANCE_HAS_HISTORY; cash 5200.00; reh-20261114-abcdef';
    expect(sanitiseDetail(text)).toBe(text);
  });
});

describe('assertRoleClaims', () => {
  it('accepts each token with the role claim of the role it is passed as', () => {
    expect(() =>
      assertRoleClaims({
        admin: jwt({ 'custom:userRole': 'TenantAdmin' }),
        principal: jwt({ 'custom:userRole': 'TenantUser' }),
        accountant: jwt({ 'custom:userRole': 'TenantUser' }),
      }),
    ).not.toThrow();
  });

  it.each([
    ['a TenantAdmin passed as the Principal', { admin: jwt({ 'custom:userRole': 'TenantAdmin' }), principal: jwt({ 'custom:userRole': 'TenantAdmin' }) }, /principal token/],
    ['a TenantAdmin passed as the Accountant', { admin: jwt({ 'custom:userRole': 'TenantAdmin' }), accountant: jwt({ 'custom:userRole': 'TenantAdmin' }) }, /accountant token/],
    ['a TenantUser passed as the TenantAdmin', { admin: jwt({ 'custom:userRole': 'TenantUser' }) }, /admin token/],
    ['no role claim', { admin: jwt({}) }, /missing/],
  ])('refuses %s', (_what, tokens, message) => {
    expect(() => assertRoleClaims(tokens)).toThrow(message);
  });
});

describe('Rehearsal.run', () => {
  it('records an unexpected error as a FAIL and still cleans up', async () => {
    const deleted: string[] = [];
    const driver = {
      listFeeStructureNames: async () => [],
      listInvoices: async () => [],
      createFeeStructure: async (f: { name: string }) => ({ id: `fee-${f.name.length}` }),
      deleteFeeStructure: async (id: string) => {
        deleted.push(id);
      },
      bulkGenerate: async () => {
        throw new TypeError('boom');
      },
      loadBooks: async () => ({ accounts: [], invoices: [], ledger: [], creditNotes: [], payments: [] }),
    } as unknown as RehearsalDriver;
    const r = new Rehearsal(driver, {
      runId: 'reh-20261114-abcdef', schoolId: 's', studentIds: ['a', 'b', 'c'], academicYear: '2083', academicYearId: 'y',
      today: '2026-11-14', log: () => {},
    });
    const summary = await r.run();
    expect(summary.result).toBe('FAIL');
    expect(summary.finishedAt).toBeDefined();
    expect(deleted).toHaveLength(2);
    expect(summary.steps.map((x) => [x.step, x.status])).toContainEqual(["Remove the run's fee structures", 'PASS']);
  });

  it('retires a billed fee the server will not delete', async () => {
    const retired: string[] = [];
    const driver = {
      listFeeStructureNames: async () => [],
      listInvoices: async () => [],
      createFeeStructure: async (f: { name: string }) => ({ id: `fee-${f.name.length}` }),
      deleteFeeStructure: async () => {
        throw new RehearsalRefusal(409, 'FEE_STRUCTURE_BILLED', 'DELETE → 409 FEE_STRUCTURE_BILLED');
      },
      retireFeeStructure: async (id: string) => {
        retired.push(id);
      },
      bulkGenerate: async () => {
        throw new TypeError('boom');
      },
      loadBooks: async () => ({ accounts: [], invoices: [], ledger: [], creditNotes: [], payments: [] }),
    } as unknown as RehearsalDriver;
    const summary = await new Rehearsal(driver, {
      runId: 'reh-20261114-abcdef', schoolId: 's', studentIds: ['a', 'b', 'c'], academicYear: '2083', academicYearId: 'y',
      today: '2026-11-14', log: () => {},
    }).run();
    expect(retired).toHaveLength(2);
    expect(summary.steps.map((x) => [x.step, x.status])).toContainEqual(["Remove the run's fee structures", 'PASS']);
  });

  it('catches an error thrown outside a step', async () => {
    const driver = {
      listFeeStructureNames: async () => [],
      listInvoices: async () => [],
      loadBooks: async () => ({ accounts: [], invoices: [], ledger: [], creditNotes: [], payments: [] }),
    } as unknown as RehearsalDriver;
    const r = new Rehearsal(driver, {
      runId: 'reh-20261114-abcdef', schoolId: 's', studentIds: ['a', 'b', 'c'], academicYear: '2083', academicYearId: 'y',
      today: '2026-11-14', log: () => {},
    });
    jest.spyOn(r, 'setup').mockRejectedValue(new Error('arn:aws:iam::123456789012:role/x lost'));
    const summary = await r.run();
    expect(summary.steps.at(-1)).toMatchObject({ step: 'Run aborted', status: 'FAIL' });
    expect(summary.steps.at(-1)!.detail).not.toContain('123456789012');
  });
});
