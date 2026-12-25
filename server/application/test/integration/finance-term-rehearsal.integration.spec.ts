/**
 * The term rehearsal (scripts/smoke-tests/finance-term-rehearsal.ts) run
 * locally: the same `Rehearsal` sequence, driven through the real finance
 * services against DynamoDB Local instead of the deployed API. After every
 * step the rehearsal runs `reconcile()` on its students' rows (and, from the
 * corrections on, checks their statements), and this spec adds
 * `assertBooks()` for each of them.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { HttpException, Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { StatementsService } from '../../microservices/finance/src/statements/statements.service';
import { localIsoDate } from '@app/common-utils';
import { loadRows } from '../../../../scripts/operations/finance-balance-reconciliation';
import {
  Rehearsal,
  RehearsalRefusal,
  newRunId,
  runLabel,
  type AccountView,
  type BooksSnapshot,
  type BulkGenerateInput,
  type BulkGenerateOutput,
  type FeeStructureInput,
  type InvoiceView,
  type OpeningBalanceInput,
  type PaymentInput,
  type PaymentView,
  type RehearsalDriver,
  type Role,
  type StatementView,
} from '../../../../scripts/smoke-tests/finance-term-rehearsal';
import { assertBooks } from './finance-books';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-rehearsal-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110a1';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220a1';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555550a1';
const studentsOf = (set: number) => [1, 2, 3].map((n) => `cccccccc-3333-4333-8333-${String(set * 10 + n).padStart(12, '0')}`);

const ctx = (role: Role) =>
  ({
    tenantId: TENANT,
    userId: `${role}-1`,
    email: `${role}@example.test`,
    role: role === 'admin' ? 'TenantAdmin' : 'TenantUser',
    jwtToken: 't',
    schoolId: SCHOOL,
  }) as any;
const ALL_ROLES: ReadonlySet<Role> = new Set<Role>(['admin', 'principal', 'accountant']);
const SCHOOL_ROLES: Record<string, string[]> = { 'principal-1': ['Principal'], 'accountant-1': ['Accountant'] };

/** Service errors as the API would answer them. */
async function refusals<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpException) {
      const body = e.getResponse() as { code?: string };
      throw new RehearsalRefusal(e.getStatus(), typeof body === 'object' ? body?.code : undefined, `${e.getStatus()} ${typeof body === 'object' ? body?.code : body}`);
    }
    throw e;
  }
}

class ServiceDriver implements RehearsalDriver {
  constructor(
    readonly doc: DynamoDBDocumentClient,
    readonly fees: FeeStructuresService,
    readonly invoices: InvoicesService,
    readonly payments: PaymentsService,
    readonly accounts: StudentAccountsService,
    readonly statements: StatementsService,
    public roles: ReadonlySet<Role>,
  ) {}

  /** Stands in for the API's @Idempotent interceptor on the routes that have it: a retried key replays. */
  private readonly replays = new Map<string, unknown>();
  private async idempotent<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (this.replays.has(key)) return this.replays.get(key) as T;
    const out = await fn();
    this.replays.set(key, out);
    return out;
  }
  readonly calls: string[] = [];

  has(role: Role): boolean {
    return this.roles.has(role);
  }

  async listFeeStructureNames(academicYear: string): Promise<string[]> {
    const page = await this.fees.list(SCHOOL, ctx('admin'), { academicYear, limit: 100 });
    return page.items.map((f) => f.name);
  }

  createFeeStructure(input: FeeStructureInput): Promise<{ id: string }> {
    return refusals(() =>
      this.fees.create(SCHOOL, { ...input, currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [] } as any, ctx('admin')),
    );
  }

  async deleteFeeStructure(id: string): Promise<void> {
    await refusals(() => this.fees.delete(SCHOOL, id, ctx('admin')));
  }

  async retireFeeStructure(id: string): Promise<void> {
    await refusals(() => this.fees.update(SCHOOL, id, { isActive: false }, ctx('admin')));
  }

  bulkGenerate(input: BulkGenerateInput, idempotencyKey: string): Promise<BulkGenerateOutput> {
    this.calls.push('bulkGenerate');
    return this.idempotent(idempotencyKey, () =>
      refusals(() => this.invoices.generateBulk(SCHOOL, { selectionMode: 'students', ...input }, ctx('admin'))),
    );
  }

  issueInvoices(invoiceIds: string[]): Promise<{ issued: number; failed: number }> {
    return refusals(() => this.invoices.bulkIssue(SCHOOL, invoiceIds, ctx('admin')));
  }

  async listInvoices(studentId: string): Promise<InvoiceView[]> {
    const page = await this.invoices.list(SCHOOL, ctx('admin'), { studentId, limit: 100 } as any);
    return page.items as unknown as InvoiceView[];
  }

  async getAccount(studentId: string): Promise<AccountView | undefined> {
    const page = await this.accounts.list(SCHOOL, ctx('admin'), { studentId } as any);
    return page.items[0] as unknown as AccountView | undefined;
  }

  recordPayment(input: PaymentInput): Promise<PaymentView> {
    this.calls.push('recordPayment');
    return refusals(() => this.payments.recordManualPayment(SCHOOL, input as any, ctx('admin'))) as Promise<PaymentView>;
  }

  async chargeAdjustmentsEnabled(): Promise<boolean> {
    return process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED === 'true';
  }

  async adjustCharge(as: Role, invoiceId: string, input: { amount: number; reason: string; idempotencyKey: string }): Promise<void> {
    await refusals(() => this.invoices.adjustCharge(SCHOOL, invoiceId, input, ctx(as)));
  }

  async refund(
    as: Role,
    paymentId: string,
    input: { amount: number; reason: string; idempotencyKey: string; mode: 'return_money' | 'price_reduced' },
  ): Promise<void> {
    this.calls.push('refund');
    await refusals(() => this.payments.refund(SCHOOL, paymentId, input, ctx(as)));
  }

  async voidPayment(as: Role, paymentId: string, reason: string): Promise<void> {
    await refusals(() => this.payments.voidPayment(SCHOOL, paymentId, reason, ctx(as)));
  }

  async setInvoiceStatus(as: Role, invoiceId: string, status: string, reason: string): Promise<void> {
    await refusals(() => this.invoices.update(SCHOOL, invoiceId, { status, reason } as any, ctx(as)));
  }

  async setOpeningBalance(as: Role, accountId: string, input: OpeningBalanceInput, idempotencyKey: string): Promise<void> {
    this.calls.push('setOpeningBalance');
    await this.idempotent(idempotencyKey, () =>
      refusals(() =>
        this.accounts.setOpeningBalance(SCHOOL, accountId, input.amount, input.asOf, input.note, ctx(as), {
          confirmExistingHistory: input.confirmExistingHistory,
        }),
      ),
    );
  }

  getStatement(accountId: string): Promise<StatementView> {
    return refusals(() => this.statements.getStatement(SCHOOL, accountId, ctx('admin'))) as Promise<StatementView>;
  }

  async loadBooks(): Promise<BooksSnapshot> {
    const rows = await loadRows(this.doc, { table: TABLE, region: 'local', tenant: TENANT, allTenants: false } as never);
    return {
      accounts: rows.BILLING_ACCOUNT as any,
      invoices: rows.INVOICE as any,
      ledger: rows.LEDGER_ENTRY as any,
      creditNotes: rows.CREDIT_NOTE as any,
      payments: rows.PAYMENT as any,
    };
  }
}

describe('finance term rehearsal on DynamoDB Local (FIN-10.1, FIN-10.2)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let driver: ServiceDriver;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    try {
      await raw.send(new ListTablesCommand({ Limit: 1 }));
    } catch (error) {
      throw new Error(`Local DynamoDB is not reachable at ${ENDPOINT}: ${(error as Error).message}`);
    }
    const gsi = (n: number) => ({
      IndexName: `GSI${n}`,
      KeySchema: [
        { AttributeName: `gsi${n}pk`, KeyType: 'HASH' as const },
        { AttributeName: `gsi${n}sk`, KeyType: 'RANGE' as const },
      ],
      Projection: { ProjectionType: 'ALL' as const },
    });
    await raw.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'tenantId', KeyType: 'HASH' },
          { AttributeName: 'entityKey', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: [
          { AttributeName: 'tenantId', AttributeType: 'S' },
          { AttributeName: 'entityKey', AttributeType: 'S' },
          ...[1, 2].flatMap((n) => [
            { AttributeName: `gsi${n}pk`, AttributeType: 'S' as const },
            { AttributeName: `gsi${n}sk`, AttributeType: 'S' as const },
          ]),
        ],
        GlobalSecondaryIndexes: [gsi(1), gsi(2)],
      }),
    );
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);

    const identity = financeIdentityStub({
      getStudentInfo: jest.fn(async (id: string) => ({
        studentId: id, schoolId: SCHOOL, firstName: 'Rehearsal', lastName: 'Student', gradeLevel: '5',
      })),
      getSchoolName: jest.fn().mockResolvedValue('Rehearsal School'),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: '2083', startDate: '2026-04-14', endDate: '2027-04-13' }]),
      getSchoolRoles: jest.fn(async (userId: string) => SCHOOL_ROLES[userId] ?? []),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    const fees = new FeeStructuresService(ddb, events, identity);
    const accounts = new StudentAccountsService(ddb, identity);
    const sequence = new SequenceService();
    const invoices = new InvoicesService(
      ddb, events, identity,
      { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null) } as any,
      sequence, fees, accounts, logo,
    );
    const payments = new PaymentsService(
      ddb, events, sequence, invoices, accounts,
      { hasAdapter: jest.fn().mockReturnValue(false) } as any,
      { getEntity: jest.fn().mockResolvedValue(null) } as any,
      identity, logo,
    );
    const statements = new StatementsService(ddb, accounts, identity, logo);
    driver = new ServiceDriver(doc, fees, invoices, payments, accounts, statements, ALL_ROLES);
  });

  afterAll(async () => {
    try {
      await raw?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    raw?.destroy();
    jest.restoreAllMocks();
  });

  const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
  beforeEach(() => {
    process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true';
    driver.roles = ALL_ROLES;
  });
  afterAll(() => {
    if (flag === undefined) delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    else process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag;
  });

  const rehearsal = (students: string[], runId = newRunId(), extra: { requireSecondRoles?: boolean } = {}) =>
    new Rehearsal(driver, {
      runId,
      schoolId: SCHOOL,
      studentIds: students,
      academicYear: '2083',
      academicYearId: YEAR_ID,
      today: localIsoDate(STUB_TIME_ZONE),
      afterStep: async () => {
        for (const studentId of students) {
          if (!(await driver.getAccount(studentId))) continue;
          await assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId });
        }
      },
      log: () => {},
      ...extra,
    });

  it('the whole term: setup, bulk bill, collect, corrections and statements all pass and reconcile to zero', async () => {
    const students = studentsOf(1);
    const r = rehearsal(students);
    const summary = await r.run();

    expect(summary.steps.filter((s) => s.status !== 'PASS')).toEqual([]);
    expect(summary.result).toBe('PASS');
    expect(summary.counts).toMatchObject({
      feeStructures: 2, invoicesGenerated: 3, invoicesIssued: 3, paymentsCash: 1, paymentsCheque: 1, paymentsFamily: 1,
      chargeAdjustments: 1, refundsReturnMoney: 1, refundsPriceReduced: 1, voids: 1, writeOffs: 1, openingBalanceChanges: 2, statements: 3,
    });
    expect(summary.totals).toMatchObject({
      billed: 3 * 5200,
      collected: 5200 + 2080 + 3120 + 2600,
      adjusted: 500 + 400,
      refunded: 600 + 400,
      voided: 2080,
      writtenOff: 2080,
      openingBalanceNet: 2000,
    });
    const steps = summary.steps.map((s) => s.step);
    expect(steps).toEqual(expect.arrayContaining([
      'Charge adjustment refused to an Accountant',
      'Refund, price_reduced, refused to an Accountant',
      'Write-off refused to an Accountant',
      'Write-off of the unpaid remainder (Principal)',
      'Opening balance on an account with history needs the confirmation',
    ]));

    const [a, b, c] = students;
    // A: paid by cheque and family; the cheque voided, the rest written off.
    expect((await r.account(a)).balance).toBe(0);
    // B: half paid, then 500 adjusted away.
    expect((await r.account(b)).balance).toBe(5200 - 2600 - 500);
    // C: 600 due again after the return-money refund, plus the revised previous balance.
    expect((await r.account(c)).balance).toBe(600 + 2000);
    // Both fees were billed, so cleanup retired them: still listed, no longer active.
    expect(await driver.listFeeStructureNames('2083')).toHaveLength(2);
    expect((await driver.fees.list(SCHOOL, ctx('admin'), { academicYear: '2083', isActive: true, limit: 100 })).items).toEqual([]);
  });

  it('the statements of three new students read as docs/operations/finance-accountant-review.md predicts', async () => {
    const students = studentsOf(6);
    const r = rehearsal(students);
    expect((await r.run()).result).toBe('PASS');
    const expected = {
      A: { grossCharges: 5200, adjustments: 0, writeOffs: -2080, periodCharges: 3120, grossReceipts: 5200, creditAdjustments: 0, voids: -2080, refunds: 0, periodPayments: 3120, closingBalance: 0 },
      B: { grossCharges: 5200, adjustments: -500, writeOffs: 0, periodCharges: 4700, grossReceipts: 2600, creditAdjustments: 0, voids: 0, refunds: 0, periodPayments: 2600, closingBalance: 2100 },
      C: { grossCharges: 8200, adjustments: -1400, writeOffs: 0, periodCharges: 6800, grossReceipts: 5200, creditAdjustments: 0, voids: 0, refunds: -1000, periodPayments: 4200, closingBalance: 2600 },
    };
    for (const [i, label] of (['A', 'B', 'C'] as const).entries()) {
      const st = await driver.getStatement((await r.account(students[i])).id);
      expect({ label, previousBalance: st.previousBalance, ...expected[label] }).toEqual({
        label,
        previousBalance: 0,
        ...Object.fromEntries(Object.keys(expected[label]).map((k) => [k, (st as any)[k]])),
      });
    }
    expect((await r.account(students[2])).openingBalanceRemaining).toBe(2000);
  });

  it('with only the TenantAdmin token the Accountant checks and the Principal write-off are skipped loudly', async () => {
    driver.roles = new Set<Role>(['admin']);
    const summary = await rehearsal(studentsOf(2)).run();
    const skipped = summary.steps.filter((s) => s.status === 'SKIP').map((s) => s.step);
    expect(skipped).toEqual([
      'Charge adjustment refused to an Accountant',
      'Refund, price_reduced, refused to an Accountant',
      'Write-off refused to an Accountant',
      'Write-off of the unpaid remainder (Principal)',
    ]);
    expect(summary.steps.filter((s) => s.status === 'FAIL')).toEqual([]);
    expect(summary.counts.writeOffs).toBeUndefined();
    expect(summary.result).toBe('PASS');
  });

  it('every keyed write is sent twice and posts once', async () => {
    const before = driver.calls.length;
    const students = studentsOf(7);
    const summary = await rehearsal(students).run();
    expect(summary.result).toBe('PASS');
    const calls = driver.calls.slice(before);
    const n = (name: string) => calls.filter((c) => c === name).length;
    // cash, cheque, family; return-money and price-reduced (+ the Accountant's refused try); set and revise (+ the refused unconfirmed try)
    expect(n('recordPayment')).toBe(6);
    expect(n('refund')).toBe(5);
    expect(n('setOpeningBalance')).toBe(5);
    expect(n('bulkGenerate')).toBe(2);
    const books = await driver.loadBooks();
    const ids = new Set(students);
    const invoiceIds = new Set(books.invoices.filter((i) => ids.has(i.studentId)).map((i) => i.invoiceId));
    expect(invoiceIds.size).toBe(3);
    const payments = books.payments.filter((p: any) => (p.applications ?? []).some((a: any) => invoiceIds.has(a.invoiceId)));
    expect(payments).toHaveLength(3);
    const refunds = payments.flatMap((p: any) => p.refunds ?? []);
    expect(refunds).toHaveLength(2);
    expect(summary.totals).toMatchObject({ collected: 5200 + 2080 + 3120 + 2600, refunded: 1000, openingBalanceNet: 2000 });
  });

  it('REQUIRE_SECOND_ROLES turns a missing role token into a failure', async () => {
    driver.roles = new Set<Role>(['admin']);
    const summary = await rehearsal(studentsOf(3), newRunId(), { requireSecondRoles: true }).run();
    expect(summary.result).toBe('FAIL');
    const failed = summary.steps.filter((s) => s.status === 'FAIL').map((s) => s.step);
    expect(failed).toContain('Write-off refused to an Accountant');
    expect(failed).toContain('Write-off of the unpaid remainder (Principal)');
  });

  it('with charge adjustments off, the adjustment and the price-reduced refund are skipped loudly', async () => {
    process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'false';
    const summary = await rehearsal(studentsOf(4)).run();
    expect(summary.steps.filter((s) => s.status === 'SKIP').map((s) => s.step)).toEqual(['Charge adjustment', 'Refund, price_reduced']);
    expect(summary.steps.filter((s) => s.status === 'FAIL')).toEqual([]);
    expect(summary.counts.chargeAdjustments).toBeUndefined();
  });

  it('a run id already used at the school is refused before anything is written', async () => {
    const runId = newRunId();
    await rehearsal(studentsOf(5), runId).setup();
    const before = (await driver.loadBooks()).invoices.length;

    const summary = await rehearsal(studentsOf(5), runId).run();
    expect(summary.result).toBe('FAIL');
    expect(summary.steps[0]).toMatchObject({ status: 'FAIL', detail: expect.stringContaining('already been used') });
    expect((await driver.loadBooks()).invoices.length).toBe(before);
  });

  it('a run id is refused again after a full run whose cleanup retired its billed fee structures', async () => {
    const runId = newRunId();
    const students = studentsOf(8);
    const ours = async () => (await driver.listFeeStructureNames('2083')).filter((n) => n.includes(runLabel(runId)));
    expect((await rehearsal(students, runId).run()).result).toBe('PASS');
    const left = await ours();
    const active = (await driver.fees.list(SCHOOL, ctx('admin'), { academicYear: '2083', isActive: true, limit: 100 })).items;
    expect(left).toHaveLength(2);
    expect(active.filter((f) => f.name.includes(runLabel(runId)))).toEqual([]);
    const before = driver.calls.length;
    const rows = (await driver.loadBooks()).invoices.length;

    const summary = await rehearsal(students, runId).run();
    expect(summary.result).toBe('FAIL');
    expect(summary.steps[0]).toMatchObject({ step: 'Fee structures for the term', status: 'FAIL', detail: expect.stringContaining('already been used') });
    expect(driver.calls.slice(before)).toEqual([]);
    expect((await driver.loadBooks()).invoices.length).toBe(rows);
    expect(await ours()).toEqual(left);
  });
});
