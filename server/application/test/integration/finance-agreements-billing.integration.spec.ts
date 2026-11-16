/**
 * FIN-AG.18 — family financial agreements, billing matrix T01–T34
 * (docs/finance/FINANCE_AGREEMENTS_TEST_MATRIX.md) on DynamoDB Local.
 *
 * Real agreement, resolver, fee-structure, invoice, account, payment,
 * statement, jobs and bulk-worker services; only the identity edge is
 * stubbed. `assertBooks()` runs after every money step.
 *
 * Each case builds its own school, so cases are independent. The Wave 2
 * rows (FIN-AG.5–AG.9) carry the ticket in the name; none is `it.failing`.
 *
 * T34 runs the FIN-AG.3 report on the S4, S5 and S6 fixtures of the spike's
 * repro (docs/finance/FINANCE_AGREEMENTS_AUDIT.md §3).
 *
 * Not here: T23 and T24 (controller authz, covered by the authz-coverage
 * gate and FIN-AG.10), T27–T29 (frontend), T30 (FIN-AG.10 endpoint).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import type { BillingAgreement, CreateBillingAgreementDto, Invoice } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { ProRateService } from '../../microservices/finance/src/common/services/pro-rate.service';
import { FinanceAuditService } from '../../microservices/finance/src/common/services/finance-audit.service';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { StatementsService } from '../../microservices/finance/src/statements/statements.service';
import { AgreementsService } from '../../microservices/finance/src/agreements/agreements.service';
import { AgreementResolverService } from '../../microservices/finance/src/agreements/agreement-resolver.service';
import { EnrollmentBillingService } from '../../microservices/finance/src/webhooks/enrollment-billing.service';
import { FinanceJobsService } from '../../microservices/finance/src/bulk-ops/finance-jobs.service';
import { BulkInvoiceGenerateWorker } from '../../microservices/finance/src/bulk-ops/workers/bulk-invoice-generate.worker';
import { PerSchoolLock } from '../../microservices/finance/src/bulk-ops/util/per-school-lock';
import { EntityKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';
import { run as runAgreementsReport } from '../../../../scripts/operations/finance-agreements-report';
import { assertBooks, paisa, readBooks } from './finance-books';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-ag18-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111111a8';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555555e8';
const YEAR = '2083';

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

// The services date by UTC today, so the term is placed around it.
const TODAY = isoDay(0);
const TERM_FROM = isoDay(-60);
const TERM_TO = isoDay(240);

/** Which school academics places each student in; absent = unknown. */
const studentSchool = new Map<string, string>();

const ctxFor = (schoolId: string, userId = 'operator-1') =>
  ({ tenantId: TENANT, userId, email: 'op@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId }) as any;

describe('FIN-AG.18 agreements billing matrix on DynamoDB Local', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let fees: FeeStructuresService;
  let invoices: InvoicesService;
  let accounts: StudentAccountsService;
  let payments: PaymentsService;
  let statements: StatementsService;
  let agreements: AgreementsService;
  let jobs: FinanceJobsService;
  let worker: BulkInvoiceGenerateWorker;
  let enrollment: EnrollmentBillingService;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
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
      getStudentInfo: jest.fn(async (id: string, context: { schoolId?: string }) => {
        const schoolId = studentSchool.get(id);
        if (!schoolId || (context?.schoolId && context.schoolId !== schoolId)) return null;
        return { studentId: id, schoolId, firstName: 'Agreement', lastName: 'Student', gradeLevel: '5' };
      }),
      getSchoolName: jest.fn().mockResolvedValue('Agreement School'),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getStudentFamily: jest.fn().mockResolvedValue({ family: null }),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: YEAR, startDate: '2026-04-14', endDate: '2027-04-13' }]),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    const settings = { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null) } as any;
    const audit = new FinanceAuditService(ddb);
    const sequence = new SequenceService();
    fees = new FeeStructuresService(ddb, events, identity);
    accounts = new StudentAccountsService(ddb, identity);
    invoices = new InvoicesService(
      ddb, events, identity, settings, sequence, fees, accounts, logo,
      new AgreementResolverService(ddb), undefined, audit,
    );
    payments = new PaymentsService(
      ddb, events, sequence, invoices, accounts,
      { hasAdapter: jest.fn().mockReturnValue(false) } as any,
      { getEntity: jest.fn().mockResolvedValue(null) } as any,
      identity, logo,
    );
    statements = new StatementsService(ddb, accounts, identity, logo);
    agreements = new AgreementsService(ddb, events, identity, fees);
    jobs = new FinanceJobsService(ddb, audit);
    worker = new BulkInvoiceGenerateWorker(jobs, invoices, sequence, identity, fees, settings, ddb, new PerSchoolLock());
    enrollment = new EnrollmentBillingService(fees, invoices, accounts, new ProRateService(), events, identity);
  });

  afterAll(async () => {
    try { await raw?.send(new DeleteTableCommand({ TableName: TABLE })); } catch { /* best effort */ }
    raw?.destroy();
    jest.restoreAllMocks();
    delete process.env.BILLING_AGREEMENTS_ENABLED;
  });

  // ── Fixture ────────────────────────────────────────────────────────────
  // School S, students A1, A2 (covered) and C; tuition annual 18,000 and
  // transport monthly 900; agreement G fixed_total 20,000 (A1 12,000 / A2
  // 8,000) covering tuition.

  interface Scenario {
    school: string;
    a1: string;
    a2: string;
    c: string;
    ctx: any;
    tuition: string;
    transport: string;
    createG(overrides?: Partial<CreateBillingAgreementDto>): Promise<BillingAgreement>;
    activeG(overrides?: Partial<CreateBillingAgreementDto>): Promise<BillingAgreement>;
    bill(studentId: string, feeIds: string[], period: string, extra?: Record<string, unknown>): Promise<Invoice>;
    books(...studentIds: string[]): Promise<void>;
  }

  async function scenario(): Promise<Scenario> {
    const school = randomUUID();
    const [a1, a2, c] = [randomUUID(), randomUUID(), randomUUID()];
    for (const s of [a1, a2, c]) studentSchool.set(s, school);
    const ctx = ctxFor(school);
    const fee = (name: string, feeType: string, amount: number, frequency: string, extra: Record<string, unknown> = {}) =>
      fees.create(
        school,
        { name, feeType, amount, currency: 'NPR', frequency, gradeLevels: [], academicYear: YEAR, academicYearId: YEAR_ID, ...extra } as any,
        ctx,
      );
    const tuition = (await fee('Tuition', 'tuition', 18000, 'annual')).id;
    const transport = (await fee('Transport', 'transport', 900, 'monthly')).id;
    const createG = (overrides: Partial<CreateBillingAgreementDto> = {}) =>
      agreements.create(
        school,
        {
          title: 'Family agreement',
          payer: { name: 'Payer' },
          studentIds: [a1, a2],
          agreementType: 'fixed_total',
          terms: {
            agreementType: 'fixed_total',
            totalAmount: 20000,
            allocation: [
              { studentId: a1, amount: 12000 },
              { studentId: a2, amount: 8000 },
            ],
          },
          coveredFeeTypes: ['tuition'],
          billingFrequency: 'annual',
          currency: 'NPR',
          effectiveFrom: TERM_FROM,
          effectiveTo: TERM_TO,
          ...overrides,
        } as CreateBillingAgreementDto,
        ctx,
      );
    return {
      school, a1, a2, c, ctx, tuition, transport, createG,
      async activeG(overrides) {
        const g = await createG(overrides);
        return agreements.activate(school, g.id, { version: g.version } as any, ctx);
      },
      bill: (studentId, feeIds, period, extra = {}) =>
        invoices.generate(
          school,
          { studentId, feeStructureIds: feeIds, academicYear: YEAR, billingPeriod: period, dueDate: isoDay(30), issuedDate: TODAY, autoIssue: true, ...extra } as any,
          ctx,
        ),
      async books(...studentIds) {
        for (const studentId of studentIds) {
          await assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: school, studentId });
        }
      },
    };
  }

  async function rowsWithPrefix(prefix: string): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    let key: Record<string, any> | undefined;
    do {
      const res = await doc.send(new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': TENANT, ':p': prefix },
        ExclusiveStartKey: key,
        ConsistentRead: true,
      }));
      out.push(...(res.Items ?? []));
      key = res.LastEvaluatedKey;
    } while (key);
    return out;
  }

  const row = async (entityKey: string) =>
    (await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey }, ConsistentRead: true }))).Item;

  const studentInvoices = async (s: Scenario, studentId: string) =>
    (await rowsWithPrefix(`INVOICE#${s.school}#`)).filter((i) => i.entityType === 'INVOICE' && i.studentId === studentId);

  const agreementLines = (inv: Invoice) => inv.lineItems.filter((li: any) => li.agreementId);

  const codeOf = (e: any) => e?.response?.code ?? e?.getResponse?.()?.code;

  async function runBulkWorker(s: Scenario, studentIds: string[], feeIds: string[], period: string) {
    const job = await jobs.create(
      { schoolId: s.school, operatorId: 'operator-1', jobType: 'bulk_invoice_generate', requested: studentIds.length },
      s.ctx,
    );
    await worker.run(
      job.jobId,
      {
        schoolId: s.school,
        selectionMode: 'students',
        studentIds,
        resolvedStudentIds: studentIds,
        feeStructureIds: feeIds,
        academicYear: YEAR,
        billingPeriod: period,
        dueDate: isoDay(30),
      } as any,
      s.ctx,
    );
    const done = await jobs.get(job.jobId, s.ctx);
    const result = await jobs.getGenerateResult(done as any, s.ctx);
    return { job: done, result };
  }

  /** Moves a stored agreement's window, as time passing (or a pre-AG.1 row) would leave it. */
  async function restampDates(s: Scenario, g: BillingAgreement, from: string, to: string) {
    const set = (entityKey: string, expr: string, values: Record<string, unknown>) =>
      doc.send(new UpdateCommand({
        TableName: TABLE,
        Key: { tenantId: TENANT, entityKey },
        UpdateExpression: expr,
        ExpressionAttributeValues: values,
        ConditionExpression: 'attribute_exists(entityKey)',
      }));
    const stored = await row(EntityKeyBuilder.agreement(s.school, g.id));
    await set(
      EntityKeyBuilder.agreement(s.school, g.id),
      'SET effectiveFrom = :f, effectiveTo = :t, gsi1sk = :sk',
      { ':f': from, ':t': to, ':sk': `AGREEMENT#${stored!.status}#${from}` },
    );
    for (const studentId of g.studentIds) {
      await set(
        EntityKeyBuilder.agreementMember(s.school, studentId, g.id),
        'SET effectiveFrom = :f, effectiveTo = :t, gsi2sk = :sk',
        { ':f': from, ':t': to, ':sk': `AGREEMENT#${stored!.status}#${to}` },
      );
      if (stored!.status === 'active') {
        await set(EntityKeyBuilder.agreementActiveLock(s.school, studentId), 'SET effectiveTo = :t', { ':t': to });
      }
    }
  }

  // ── T01–T04: draft, activation, first invoice of the term ───────────────

  it('T01 a draft agreement prices nothing: tuition bills at catalog', async () => {
    const s = await scenario();
    await s.createG();
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    expect(inv.grandTotal).toBe(18000);
    expect(inv.agreementId).toBeUndefined();
    expect(agreementLines(inv)).toEqual([]);
    const preview = await invoices.previewInvoice(
      s.school,
      { studentId: s.a2, feeStructureIds: [s.tuition], academicYear: YEAR, billingPeriod: 'Kartik 2083', dueDate: isoDay(30), issuedDate: TODAY } as any,
      s.ctx,
    );
    expect(preview.total).toBe(18000);
    expect(preview.lines.every((l: any) => !l.suppressed)).toBe(true);
    await s.books(s.a1);
  });

  it('T02 activation posts nothing: no billing account, no ledger rows', async () => {
    const s = await scenario();
    const g = await s.activeG();
    expect(g.status).toBe('active');
    expect(g.version).toBe(2);
    expect(await row(EntityKeyBuilder.billingAccount(s.school, s.a1))).toBeUndefined();
    expect(await row(EntityKeyBuilder.billingAccount(s.school, s.a2))).toBeUndefined();
    expect(await rowsWithPrefix('LEDGER#')).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ schoolId: s.school })]),
    );
    for (const studentId of [s.a1, s.a2]) {
      expect((await row(EntityKeyBuilder.agreementActiveLock(s.school, studentId)))?.agreementId).toBe(g.id);
    }
  });

  it('T03 + T04 fixed total for two students: the agreement line replaces tuition, transport stays catalog', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const i1 = await s.bill(s.a1, [s.tuition, s.transport], 'Kartik 2083');
    const i2 = await s.bill(s.a2, [s.tuition, s.transport], 'Kartik 2083');
    await s.books(s.a1, s.a2);

    expect(paisa(i1.grandTotal)).toBe(1_290_000);
    expect(paisa(i2.grandTotal)).toBe(890_000);
    for (const inv of [i1, i2]) {
      expect(inv).toMatchObject({ feeOverrideMode: 'agreement', agreementId: g.id, agreementVersion: 2 });
      expect(await row(EntityKeyBuilder.invoice(s.school, inv.id))).toMatchObject({ agreementChainId: g.id });
      const [line] = agreementLines(inv);
      expect(line).toMatchObject({ agreementId: g.id, agreementVersion: 2, suppressedFeeStructureIds: [s.tuition] });
      expect(inv.lineItems.find((li: any) => li.feeStructureId === s.tuition)).toBeUndefined();
      const transport = inv.lineItems.find((li: any) => li.feeStructureId === s.transport)!;
      expect(transport).toMatchObject({ amount: 900, total: 900 });
      expect(transport.agreementId).toBeUndefined();
      expect(await row(EntityKeyBuilder.agreementTermLock(s.school, inv.studentId, g.id))).toMatchObject({ agreementChainId: g.id });
    }
    const agreementTotal = [i1, i2].flatMap(agreementLines).reduce((sum, li: any) => sum + paisa(li.total), 0);
    expect(agreementTotal).toBe(2_000_000);
  });

  it('every generation path prices a covered student the same: single, preview, bulk preview, bulk worker, enrollment', async () => {
    const s = await scenario();
    await s.activeG();
    const req = { feeStructureIds: [s.tuition, s.transport], academicYear: YEAR, billingPeriod: 'Kartik 2083', dueDate: isoDay(30) };

    const preview = await invoices.previewInvoice(s.school, { ...req, studentId: s.a1, issuedDate: TODAY } as any, s.ctx);
    expect(preview.total).toBe(12900);
    expect(preview.blockers).toEqual([]);

    const bulk = await invoices.bulkPreview(
      s.school,
      { selectionMode: 'students', studentIds: [s.a1, s.a2, s.c], ...req, detail: 'lines' },
      s.ctx,
    );
    const byStudent = new Map((bulk.students as any[]).map((r) => [r.studentId, r]));
    expect(byStudent.get(s.a1)).toMatchObject({ billingSource: 'mixed', status: 'billable', total: 12900, agreementAmount: 12000 });
    expect(byStudent.get(s.a2)).toMatchObject({ billingSource: 'mixed', status: 'billable', total: 8900 });
    expect(byStudent.get(s.c)).toMatchObject({ billingSource: 'standard', status: 'billable', total: 18900 });
    expect(bulk.totals).toEqual({ invoices: 3, students: 3, total: 40700 });

    const { result } = await runBulkWorker(s, [s.a1, s.a2, s.c], req.feeStructureIds, req.billingPeriod);
    expect(result?.skippedStudents).toEqual([]);
    const generated = new Map<string, number>();
    for (const id of result!.invoiceIds) {
      const inv = await invoices.get(s.school, id, s.ctx);
      generated.set(inv.studentId, inv.grandTotal);
    }
    expect(Object.fromEntries(generated)).toEqual({ [s.a1]: 12900, [s.a2]: 8900, [s.c]: 18900 });
    await s.books();

    // The single path on another covered student of the same term.
    const single = await scenario();
    await single.activeG();
    const inv = await single.bill(single.a1, [single.tuition, single.transport], 'Kartik 2083');
    expect(inv.grandTotal).toBe(12900);
    await single.books(single.a1);
  });

  // ── T05–T07: the second invoice of the term (FIN-AG.5, #753) ────────────

  it('T05 [FIN-AG.5] the second invoice of the term bills transport and drops already-priced tuition', async () => {
    const s = await scenario();
    await s.activeG();
    await s.bill(s.a1, [s.tuition, s.transport], 'Kartik 2083');
    const second = await s.bill(s.a1, [s.tuition, s.transport], 'Mangsir 2083');
    expect(second.grandTotal).toBe(900);
    expect(agreementLines(second)).toEqual([]);
    const all = await studentInvoices(s, s.a1);
    const agreementSum = all.flatMap((i) => i.lineItems).filter((li: any) => li.agreementId).reduce((t: number, li: any) => t + paisa(li.total), 0);
    expect(agreementSum).toBe(1_200_000);
    await s.books(s.a1);
  });

  it('T06 [FIN-AG.5 #753] per_student: another covered fee type billed later prices at the agreed amount', async () => {
    const s = await scenario();
    const exam = (await fees.create(
      s.school,
      { name: 'Exam', feeType: 'exam', amount: 2500, currency: 'NPR', frequency: 'one_time', gradeLevels: [], academicYear: YEAR, academicYearId: YEAR_ID } as any,
      s.ctx,
    )).id;
    await s.activeG({
      studentIds: [s.a1],
      agreementType: 'per_student',
      terms: {
        agreementType: 'per_student',
        lines: [
          { studentId: s.a1, feeType: 'tuition', amount: 15000 },
          { studentId: s.a1, feeType: 'exam', amount: 2000 },
        ],
      },
      coveredFeeTypes: ['tuition', 'exam'],
    } as any);
    const first = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    expect(first.grandTotal).toBe(15000);
    const later = await s.bill(s.a1, [exam], 'Mangsir 2083');
    expect(agreementLines(later).map((li: any) => li.total)).toEqual([2000]);
    await s.books(s.a1);
  });

  it('T06b [FIN-AG.5] per_student: a legacy chain-wide lock blocks only the fee types its invoice priced', async () => {
    const s = await scenario();
    const exam = (await fees.create(
      s.school,
      { name: 'Exam', feeType: 'exam', amount: 2500, currency: 'NPR', frequency: 'one_time', gradeLevels: [], academicYear: YEAR, academicYearId: YEAR_ID } as any,
      s.ctx,
    )).id;
    const g = await s.activeG({
      studentIds: [s.a1],
      agreementType: 'per_student',
      terms: {
        agreementType: 'per_student',
        lines: [
          { studentId: s.a1, feeType: 'tuition', amount: 15000 },
          { studentId: s.a1, feeType: 'exam', amount: 2000 },
        ],
      },
      coveredFeeTypes: ['tuition', 'exam'],
    } as any);
    const first = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    // Rewind the first invoice to its pre-Wave-2 shape: one chain-wide lock, no lock keys.
    const lockPrefix = `AGREEMENT_TERM_LOCK#${s.school}#${s.a1}#${g.id}`;
    const [typed] = await rowsWithPrefix(`${lockPrefix}#`);
    await doc.send(new DeleteCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: typed.entityKey } }));
    await doc.send(new PutCommand({ TableName: TABLE, Item: { ...typed, entityKey: lockPrefix } }));
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.invoice(s.school, first.id) },
      UpdateExpression: 'REMOVE agreementLockKeys',
    }));

    const later = await s.bill(s.a1, [exam], 'Mangsir 2083');
    expect(agreementLines(later).map((li: any) => [li.feeType, li.total])).toEqual([['exam', 2000]]);
    expect(later.lineItems.every((li: any) => li.feeType !== 'tuition')).toBe(true);
    // Tuition, the fee type the legacy invoice priced, is still refused.
    await expect(s.bill(s.a1, [s.tuition], 'Poush 2083')).rejects.toMatchObject({
      response: { code: 'AGREEMENT_ACTIVE' },
    });
    await s.books(s.a1);
  });

  it('R1 [FIN-AG.8] cross-chain: a recreated agreement does not price again a fee the cancelled one priced', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const first = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    expect(first.grandTotal).toBe(12000);
    await agreements.cancel(s.school, g.id, { version: g.version, reason: 'recreate with corrected terms' } as any, s.ctx);
    await s.activeG({ title: 'Recreated' });
    await expect(s.bill(s.a1, [s.tuition], 'Kartik 2083')).rejects.toMatchObject({
      response: { code: 'FEE_PRICED_BY_AGREEMENT', invoiceId: first.id },
    });
    const { result } = await runBulkWorker(s, [s.a1], [s.tuition], 'Kartik 2083');
    expect(result?.invoiceIds ?? []).toEqual([]);
    expect((await studentInvoices(s, s.a1)).map((i) => i.invoiceId)).toEqual([first.id]);
    await s.books(s.a1);
  });

  it('R5 a re-version that widens a billed fixed total is refused; a narrowing one is allowed', async () => {
    const s = await scenario();
    const g = await s.activeG();
    await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    await expect(agreements.update(s.school, g.id, {
      version: g.version, coveredFeeTypes: ['tuition', 'transport'], agreementType: 'fixed_total',
      terms: { agreementType: 'fixed_total', totalAmount: 25000, allocation: [{ studentId: s.a1, amount: 15000 }, { studentId: s.a2, amount: 10000 }] },
    } as any, s.ctx)).rejects.toMatchObject({ response: { code: 'AGREEMENT_REVERSION_AFTER_BILLING' } });
    // Raising the billed student alone is refused too.
    await expect(agreements.update(s.school, g.id, {
      version: g.version, agreementType: 'fixed_total',
      terms: { agreementType: 'fixed_total', totalAmount: 21000, allocation: [{ studentId: s.a1, amount: 13000 }, { studentId: s.a2, amount: 8000 }] },
    } as any, s.ctx)).rejects.toMatchObject({ response: { code: 'AGREEMENT_REVERSION_AFTER_BILLING' } });
    expect((await agreements.get(s.school, g.id, s.ctx)).status).toBe('active');
    const v2 = await agreements.update(s.school, g.id, {
      version: g.version, agreementType: 'fixed_total',
      terms: { agreementType: 'fixed_total', totalAmount: 19000, allocation: [{ studentId: s.a1, amount: 12000 }, { studentId: s.a2, amount: 7000 }] },
    } as any, s.ctx);
    expect(v2.id).not.toBe(g.id);
    await s.books(s.a1);
  });

  it('R6 [FIN-AG.8] a recreated wider fixed total is refused while the earlier agreement invoice is live', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const first = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    await agreements.cancel(s.school, g.id, { version: g.version, reason: 'widen to transport' } as any, s.ctx);
    await s.activeG({
      coveredFeeTypes: ['tuition', 'transport'],
      terms: { agreementType: 'fixed_total', totalAmount: 25000, allocation: [{ studentId: s.a1, amount: 15000 }, { studentId: s.a2, amount: 10000 }] },
    } as any);
    await expect(s.bill(s.a1, [s.transport], 'Kartik 2083')).rejects.toMatchObject({
      response: { code: 'FEE_PRICED_BY_AGREEMENT', invoiceId: first.id },
    });
    const { result } = await runBulkWorker(s, [s.a1], [s.transport], 'Kartik 2083');
    expect(result?.invoiceIds ?? []).toEqual([]);
    expect((await studentInvoices(s, s.a1)).map((i) => i.invoiceId)).toEqual([first.id]);
    // Once the earlier invoice is cancelled, the new agreement prices the term.
    await invoices.update(s.school, first.id, { status: 'cancelled', reason: 'Re-billed under the new agreement' } as any, s.ctx);
    const rebilled = await s.bill(s.a1, [s.transport], 'Kartik 2083');
    expect(agreementLines(rebilled).map((li: any) => li.total)).toEqual([15000]);
    await s.books(s.a1);
  });

  it('T07 [FIN-AG.5] a bulk run after the first agreement invoice bills everyone; nobody is skipped for uncovered fees', async () => {
    const s = await scenario();
    await s.activeG();
    await s.bill(s.a1, [s.tuition, s.transport], 'Kartik 2083');
    const { result } = await runBulkWorker(s, [s.a1, s.c], [s.tuition, s.transport], 'Mangsir 2083');
    expect(result?.skippedStudents).toEqual([]);
    expect(result?.invoiceIds).toHaveLength(2);
    await s.books(s.a1, s.c);
  });

  // ── T08–T09: enrollment, retries and concurrency ────────────────────────

  it('T08 the enrollment webhook prices a covered student by the agreement and auto-issues', async () => {
    const s = await scenario();
    const g = await s.activeG();
    await fees.create(
      s.school,
      { name: 'Tuition on enrolment', feeType: 'tuition', amount: 18000, currency: 'NPR', frequency: 'annual', gradeLevels: [], academicYear: YEAR, academicYearId: YEAR_ID, autoApplyOnEnrollment: true } as any,
      s.ctx,
    );
    const res = await enrollment.handleEnrollment(
      {
        tenantId: TENANT,
        schoolId: s.school,
        studentId: s.a1,
        studentName: 'Agreement Student',
        gradeLevel: '5',
        academicYearId: YEAR_ID,
        enrollmentId: randomUUID(),
        enrollmentDate: TODAY,
      } as any,
      s.ctx,
    );
    const inv = await invoices.get(s.school, res.invoiceId!, s.ctx);
    expect(inv.status).toBe('issued');
    expect(inv).toMatchObject({ agreementId: g.id, grandTotal: 12000 });
    await s.books(s.a1);
  });

  it('T09 six concurrent agreement generations bill once and hold one term lock', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => s.bill(s.a1, [s.tuition], 'Kartik 2083')),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(['AGREEMENT_ACTIVE', 'DUPLICATE_PERIOD', 'CONCURRENT_UPDATE']).toContain(codeOf(r.reason));
    }
    const live = (await studentInvoices(s, s.a1)).filter((i) => i.status !== 'cancelled');
    expect(live).toHaveLength(1);
    expect((await rowsWithPrefix(`AGREEMENT_TERM_LOCK#${s.school}#${s.a1}#`)).map((l) => l.agreementChainId)).toEqual([g.id]);
    await s.books(s.a1);
  });

  it('R2 [FIN-AG.6] an agreement invoice and an override for the same fee and period: exactly one commits', async () => {
    const s = await scenario();
    await s.activeG();
    const res = await Promise.allSettled([
      s.bill(s.a1, [s.tuition], 'Kartik 2083'),
      s.bill(s.a1, [s.tuition], 'Kartik 2083', { overrideAgreement: true, overrideReason: 'family asked for catalog billing' }),
    ]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of res) {
      if (r.status === 'rejected') expect(['DUPLICATE_PERIOD', 'AGREEMENT_ALREADY_PRICED', 'CONCURRENT_UPDATE']).toContain(codeOf(r.reason));
    }
    expect((await studentInvoices(s, s.a1)).filter((i) => i.status !== 'cancelled')).toHaveLength(1);
    await s.books(s.a1);
  });

  it('R2b cancelling the agreement invoice releases the period claim on the fee it replaced', async () => {
    const s = await scenario();
    await s.activeG();
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    await invoices.update(s.school, inv.id, { status: 'cancelled', reason: 'Billed in error' } as any, s.ctx);
    const again = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    expect(again.grandTotal).toBe(12000);
    await s.books(s.a1);
  });

  it('[AG-D11] a covered fee taxed after activation is refused, not billed without its tax', async () => {
    const s = await scenario();
    await s.activeG();
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.feeStructure(s.school, s.tuition) },
      UpdateExpression: 'SET taxRate = :r',
      ExpressionAttributeValues: { ':r': 13 },
    }));
    await expect(s.bill(s.a1, [s.tuition], 'Kartik 2083')).rejects.toMatchObject({
      response: { code: 'AGREEMENT_COVERS_TAXED_FEE' },
    });
    expect(await studentInvoices(s, s.a1)).toEqual([]);
  });

  // ── T10–T11: override (FIN-AG.6) ────────────────────────────────────────

  it('T10 [FIN-AG.6] an override after the term is priced is refused and writes nothing', async () => {
    const s = await scenario();
    await s.activeG();
    await s.bill(s.a2, [s.tuition], 'Kartik 2083');
    const before = await readBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: s.school, studentId: s.a2 });
    await expect(s.bill(s.a2, [s.tuition], 'Kartik 2083', { overrideAgreement: true, overrideReason: 'Family asked for catalog billing' }))
      .rejects.toMatchObject({ response: { code: 'AGREEMENT_ALREADY_PRICED' } });
    const after = await readBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: s.school, studentId: s.a2 });
    expect(after.account.balance).toBe(before.account.balance);
    await s.books(s.a2);
  });

  it('T11 an override before the term is priced bills catalog and leaves a durable bypass row', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083', { overrideAgreement: true, overrideReason: 'Family asked for catalog billing' });
    expect(inv.grandTotal).toBe(18000);
    expect(inv.agreementId).toBeUndefined();
    const bypass = (await rowsWithPrefix('AUDIT#FINANCE_BULK#')).filter(
      (r) => r.eventType === 'finance.agreement.bypassed' && r.invoiceId === inv.id,
    );
    expect(bypass).toHaveLength(1);
    expect(JSON.stringify(bypass[0])).toContain(g.id);
    expect(JSON.stringify(bypass[0])).toContain('Family asked for catalog billing');
    await s.books(s.a1);
  });

  it('T11 [FIN-AG.6] an override needs a reason of at least 10 characters', async () => {
    const s = await scenario();
    await s.activeG();
    for (const extra of [{ overrideAgreement: true }, { overrideAgreement: true, overrideReason: ' too short ' }]) {
      await expect(s.bill(s.a1, [s.tuition], 'Kartik 2083', extra)).rejects.toMatchObject({
        response: { code: 'AGREEMENT_OVERRIDE_REASON_REQUIRED' },
      });
      await expect(
        invoices.previewInvoice(
          s.school,
          { studentId: s.a1, feeStructureIds: [s.tuition], academicYear: YEAR, billingPeriod: 'Kartik 2083', dueDate: isoDay(30), issuedDate: TODAY, ...extra } as any,
          s.ctx,
        ),
      ).rejects.toMatchObject({ response: { code: 'AGREEMENT_OVERRIDE_REASON_REQUIRED' } });
    }
    expect(await studentInvoices(s, s.a1)).toEqual([]);
  });

  it('T11 [FIN-AG.6] an override still runs the annual and period duplicate guards', async () => {
    const s = await scenario();
    await s.activeG();
    await s.bill(s.a1, [s.tuition], 'Kartik 2083', { overrideAgreement: true, overrideReason: 'Family asked for catalog billing' });
    await expect(s.bill(s.a1, [s.tuition], 'Kartik 2083', { overrideAgreement: true, overrideReason: 'Family asked for catalog billing' })).rejects.toMatchObject({
      response: { code: expect.stringMatching(/DUPLICATE/) },
    });
    await s.books(s.a1);
  });

  // ── T12–T15: drafts and cancellation (FIN-AG.7, FIN-AG.8) ───────────────

  it('T12 [FIN-AG.7] activation lists a covering standard draft, and issuing that draft is refused', async () => {
    const s = await scenario();
    const draft = await s.bill(s.a1, [s.tuition], 'Kartik 2083', { autoIssue: false });
    const g = await s.createG();
    await expect(agreements.activate(s.school, g.id, { version: g.version } as any, s.ctx)).rejects.toMatchObject({
      response: { code: 'CONFLICTING_OPEN_INVOICES', conflicts: [expect.objectContaining({ invoiceId: draft.id })] },
    });
    await agreements.activate(s.school, g.id, { version: g.version, acknowledgeOpenInvoices: true } as any, s.ctx);
    await expect(invoices.issue(s.school, draft.id, s.ctx)).rejects.toMatchObject({ response: { code: 'AGREEMENT_COVERS_DRAFT' } });
    await s.books(s.a1);
  });

  it('T13 [FIN-AG.8] after cancelling a billed agreement, the same year\'s tuition is not billed again at catalog', async () => {
    const s = await scenario();
    const g = await s.activeG();
    await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    await agreements.cancel(s.school, g.id, { version: g.version, reason: 'family withdrew' } as any, s.ctx);
    await expect(s.bill(s.a1, [s.tuition], 'Mangsir 2083')).rejects.toMatchObject({ response: { code: 'FEE_PRICED_BY_AGREEMENT' } });
    // The bulk preview says the same, naming the invoice that priced it.
    const bulk = await invoices.bulkPreview(
      s.school,
      { selectionMode: 'students', studentIds: [s.a1], feeStructureIds: [s.tuition], academicYear: YEAR, billingPeriod: 'Mangsir 2083', detail: 'lines' },
      s.ctx,
    );
    const [rowA1] = bulk.students as any[];
    expect(rowA1.status).toBe('duplicate');
    expect(rowA1.blockers).toEqual([expect.objectContaining({ code: 'FEE_PRICED_BY_AGREEMENT', invoiceId: expect.any(String), invoiceNumber: expect.any(String) })]);
    expect(bulk.totals.invoices).toBe(0);
    await s.books(s.a1);
  });

  it('[FIN-AG.10/12/14/15] summary, list counts, detail and the durable audit trail', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const inv = await s.bill(s.a1, [s.tuition, s.transport], 'Kartik 2083');
    const draft = await s.createG({ studentIds: [s.c], terms: { agreementType: 'fixed_total', totalAmount: 5000, allocation: [{ studentId: s.c, amount: 5000 }] } } as any);
    await agreements.cancel(s.school, draft.id, { version: draft.version, reason: 'raised by mistake' } as any, s.ctx);
    await s.createG({ studentIds: [s.c], terms: { agreementType: 'fixed_total', totalAmount: 5000, allocation: [{ studentId: s.c, amount: 5000 }] } } as any);

    // 12,900 invoice (12,000 agreement + 900 transport): 2,580 paid is 2,400 of the agreement share.
    await payments.recordManualPayment(s.school, { invoiceId: inv.id, gateway: 'cash', amount: 2580 } as any, s.ctx);
    const summary = await agreements.getStudentSummary(s.a1, s.school, s.ctx);
    expect(summary.items).toEqual([expect.objectContaining({
      agreementId: g.id, status: 'active', termsVersion: 1, allocation: 12000, billed: 12000, paid: 2400, outstanding: 9600, notYetBilled: 0, invoiceCount: 1,
    })]);
    expect((await agreements.getStudentSummary(s.a2, s.school, s.ctx)).items[0]).toMatchObject({ allocation: 8000, billed: 0, paid: 0, outstanding: 0, notYetBilled: 8000 });

    const list = await agreements.list(s.school, s.ctx);
    expect(list.summary).toMatchObject({ studentsCovered: 2, activeCount: 1, draftCount: 1 });

    const detail = await agreements.getDetail(s.school, g.id, s.ctx);
    expect(detail.students.map((st) => st.studentId).sort()).toEqual([s.a1, s.a2].sort());
    // The roster stub names nobody: A1 is named by the billing account its invoice opened; A2 stays unresolved.
    const byId = new Map(detail.students.map((st) => [st.studentId, st]));
    expect(byId.get(s.a1)).toMatchObject({
      resolved: true, atSchool: false, name: expect.any(String),
      progress: { allocation: 12000, billed: 12000, paid: 2400, outstanding: 9600, notYetBilled: 0, invoiceCount: 1 },
    });
    expect(byId.get(s.a2)).toEqual({
      studentId: s.a2, resolved: false, atSchool: false,
      progress: { allocation: 8000, billed: 0, paid: 0, outstanding: 0, notYetBilled: 8000, invoiceCount: 0 },
    });
    expect(detail.relatedInvoices).toEqual([expect.objectContaining({
      invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, amount: inv.grandTotal,
      agreementShare: 12000, amountDue: inv.grandTotal - 2580, dueDate: inv.dueDate,
    })]);
    expect(detail.actorNames).toEqual(expect.any(Object));
    expect(detail.auditTrail.map((e) => e.action)).toEqual(['created', 'activated']);
    expect(detail.auditTrail[1]).toMatchObject({ actor: 'Operator One', termsVersion: 1, termsHash: expect.stringMatching(/^[0-9a-f]{64}$/) });

    const renamed = await agreements.update(s.school, g.id, { version: (await agreements.get(s.school, g.id, s.ctx)).version, title: 'Renamed agreement' } as any, s.ctx);
    expect(renamed.id).toBe(g.id);
    const editedTrail = (await agreements.getDetail(s.school, g.id, s.ctx)).auditTrail;
    expect(editedTrail.map((e) => [e.action, e.reason])).toEqual([['created', undefined], ['activated', undefined], ['updated', 'Edited: title']]);

    const cancelledTrail = (await agreements.getDetail(s.school, draft.id, s.ctx)).auditTrail;
    expect(cancelledTrail.map((e) => [e.action, e.reason])).toEqual([['created', undefined], ['cancelled', 'raised by mistake']]);
  });

  it('[FIN-AG.15] the invoice list filters by agreement chain, and a page holds its matches', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const priced = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    await s.bill(s.c, [s.tuition], 'Kartik 2083');
    await s.bill(s.c, [s.transport], 'Kartik 2083');
    const page = await invoices.list(s.school, s.ctx, { agreementChainId: g.id, limit: 1 });
    expect(page.items.map((i) => i.id)).toEqual([priced.id]);
    expect((await invoices.list(s.school, s.ctx, { agreementChainId: randomUUID() })).items).toEqual([]);
  });

  it('T14 cancelling before anything is billed frees the locks; tuition bills at catalog', async () => {
    const s = await scenario();
    const g = await s.activeG();
    await agreements.cancel(s.school, g.id, { version: g.version, reason: 'not needed' } as any, s.ctx);
    expect(await row(EntityKeyBuilder.agreementActiveLock(s.school, s.a1))).toBeUndefined();
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    expect(inv.grandTotal).toBe(18000);
    expect(inv.agreementId).toBeUndefined();
    await s.books(s.a1);
  });

  it('T15 cancelling an agreement leaves its paid invoice and the payment unchanged', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    const payment = await payments.recordManualPayment(s.school, { invoiceId: inv.id, gateway: 'cash', amount: 5000 } as any, s.ctx);
    await s.books(s.a1);
    const beforeInvoice = await row(EntityKeyBuilder.invoice(s.school, inv.id));
    await agreements.cancel(s.school, g.id, { version: g.version, reason: 'family withdrew' } as any, s.ctx);
    const afterInvoice = await row(EntityKeyBuilder.invoice(s.school, inv.id));
    expect(afterInvoice).toEqual(beforeInvoice);
    expect(afterInvoice).toMatchObject({ status: 'partially_paid', amountPaid: 5000, agreementId: g.id });
    expect((await payments.getReceipt(s.school, payment.id, s.ctx)).status ?? 'completed').toBe('completed');
    await s.books(s.a1);
  });

  // ── T16–T17: versioning (FIN-AG.9) ──────────────────────────────────────

  it('T16 [FIN-AG.9] a title edit keeps the terms version the invoice pinned', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    const edited = await agreements.update(s.school, g.id, { title: 'Renamed', version: g.version } as any, s.ctx);
    expect(edited.id).toBe(g.id);
    expect((edited as any).termsVersion).toEqual(expect.any(Number));
    expect((inv as any).agreementTermsVersion).toBe((edited as any).termsVersion);
  });

  it('T17 a financial edit makes a new version and supersedes the old; the priced student is not billed again', async () => {
    const s = await scenario();
    const g = await s.activeG();
    await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    const v2 = await agreements.update(
      s.school,
      g.id,
      {
        version: g.version,
        agreementType: 'fixed_total',
        terms: { agreementType: 'fixed_total', totalAmount: 21000, allocation: [{ studentId: s.a1, amount: 12000 }, { studentId: s.a2, amount: 9000 }] },
      } as any,
      s.ctx,
    );
    expect(v2.id).not.toBe(g.id);
    expect(v2.versionParentId).toBe(g.id);
    expect((await row(EntityKeyBuilder.agreement(s.school, g.id)))?.status).toBe('superseded');
    await expect(s.bill(s.a1, [s.tuition], 'Mangsir 2083')).rejects.toMatchObject({ response: { code: 'AGREEMENT_ACTIVE' } });
    const a2 = await s.bill(s.a2, [s.tuition], 'Kartik 2083');
    expect(a2).toMatchObject({ agreementId: v2.id, grandTotal: 9000 });
    expect(await row(EntityKeyBuilder.invoice(s.school, a2.id))).toMatchObject({ agreementChainId: g.id });
    await s.books(s.a1, s.a2);
  });

  it('T17/T31 [FIN-AG.9] an agreement invoice pins the terms version, terms hash and approver', async () => {
    const s = await scenario();
    await s.activeG();
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    expect(inv).toMatchObject({
      agreementTermsVersion: 1,
      agreementTermsHash: expect.any(String),
      agreementApprovedBy: 'operator-1',
      agreementApprovedAt: expect.any(String),
    });
  });

  it('AG-D6 activation and a financial re-version are TenantAdmin only (403 AGREEMENT_ACTIVATION_TENANT_ADMIN_ONLY)', async () => {
    const s = await scenario();
    const staff = { ...s.ctx, role: 'SchoolAdmin', userId: 'staff-1' };
    const draft = await s.createG();
    await expect(agreements.activate(s.school, draft.id, { version: draft.version } as any, staff)).rejects.toMatchObject({
      response: { code: 'AGREEMENT_ACTIVATION_TENANT_ADMIN_ONLY' },
    });
    expect(await row(EntityKeyBuilder.agreementActiveLock(s.school, s.a1))).toBeUndefined();
    const g = await agreements.activate(s.school, draft.id, { version: draft.version } as any, s.ctx);
    await expect(agreements.update(
      s.school,
      g.id,
      { version: g.version, agreementType: 'fixed_total', terms: { agreementType: 'fixed_total', totalAmount: 21000, allocation: [{ studentId: s.a1, amount: 12000 }, { studentId: s.a2, amount: 9000 }] } } as any,
      staff,
    )).rejects.toMatchObject({ response: { code: 'AGREEMENT_ACTIVATION_TENANT_ADMIN_ONLY' } });
    await expect(agreements.update(s.school, g.id, { version: g.version, title: 'Renamed by staff' } as any, staff))
      .resolves.toMatchObject({ title: 'Renamed by staff' });
  });

  it('AG-D11 an agreement covering a fee type the school taxes cannot activate (400 AGREEMENT_COVERS_TAXED_FEE)', async () => {
    const s = await scenario();
    await fees.create(
      s.school,
      { name: 'Taxed tuition', feeType: 'tuition', amount: 5000, currency: 'NPR', frequency: 'annual', gradeLevels: [], academicYear: YEAR, academicYearId: YEAR_ID, taxRate: 13 } as any,
      s.ctx,
    );
    const g = await s.createG();
    await expect(agreements.activate(s.school, g.id, { version: g.version } as any, s.ctx)).rejects.toMatchObject({
      response: { code: 'AGREEMENT_COVERS_TAXED_FEE' },
    });
    expect(await row(EntityKeyBuilder.agreementActiveLock(s.school, s.a1))).toBeUndefined();
  });

  // ── T18–T22: dates, overlap and school ──────────────────────────────────

  it('T18 an agreement that starts after the issue date does not price the invoice (AG-D1 interim: issue date)', async () => {
    const s = await scenario();
    await s.activeG({ effectiveFrom: isoDay(16), effectiveTo: isoDay(200) });
    const inv = await s.bill(s.a1, [s.tuition], 'Poush 2083');
    expect(inv.grandTotal).toBe(18000);
    expect(inv.agreementId).toBeUndefined();
    await s.books(s.a1);
  });

  it('T19 an expired agreement prices nothing, and a new activation reclaims its lock', async () => {
    const s = await scenario();
    const g = await s.activeG();
    await restampDates(s, g, isoDay(-300), isoDay(-1));
    const inv = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    expect(inv.grandTotal).toBe(18000);
    expect((await agreements.get(s.school, g.id, s.ctx)).status).toBe('expired');

    const next = await s.createG({ effectiveFrom: isoDay(1), effectiveTo: isoDay(200), studentIds: [s.a2], terms: { agreementType: 'fixed_total', totalAmount: 8000, allocation: [{ studentId: s.a2, amount: 8000 }] } } as any);
    const activated = await agreements.activate(s.school, next.id, { version: next.version } as any, s.ctx);
    expect((await row(EntityKeyBuilder.agreementActiveLock(s.school, s.a2)))?.agreementId).toBe(activated.id);
    await s.books(s.a1);
  });

  it('T20 a second agreement for a covered student: advisory 409 at create, AGREEMENT_OVERLAP at activation', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const solo = { studentIds: [s.a1], terms: { agreementType: 'fixed_total', totalAmount: 12000, allocation: [{ studentId: s.a1, amount: 12000 }] } } as any;
    await expect(s.createG(solo)).rejects.toMatchObject({ response: { code: 'AGREEMENT_OVERLAP', conflictingAgreementId: g.id } });
    const later = await s.createG({ ...solo, effectiveFrom: isoDay(250), effectiveTo: isoDay(400) });
    await expect(agreements.activate(s.school, later.id, { version: later.version } as any, s.ctx)).rejects.toMatchObject({
      response: { code: 'AGREEMENT_OVERLAP' },
    });
  });

  it('T21 a covered student who moved school is refused at generation and never priced at the new school', async () => {
    const s = await scenario();
    await s.activeG();
    const other = await scenario();
    studentSchool.set(s.a1, other.school);
    await expect(s.bill(s.a1, [s.tuition], 'Kartik 2083')).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_IN_SCHOOL' } });
    const there = await other.bill(s.a1, [other.tuition], 'Kartik 2083');
    expect(there.grandTotal).toBe(18000);
    expect(there.agreementId).toBeUndefined();
    studentSchool.set(s.a1, s.school);
  });

  it('T22 an agreement naming another school\'s student is refused with AGREEMENT_STUDENT_NOT_ENROLLED', async () => {
    const s = await scenario();
    const other = await scenario();
    await expect(s.createG({ studentIds: [s.a1, other.a1], terms: { agreementType: 'fixed_total', totalAmount: 20000, allocation: [{ studentId: s.a1, amount: 12000 }, { studentId: other.a1, amount: 8000 }] } } as any))
      .rejects.toMatchObject({ response: { code: 'AGREEMENT_STUDENT_NOT_ENROLLED', studentIds: [other.a1] } });
  });

  // ── T25–T26: concurrency and implausible dates ──────────────────────────

  it('T25 concurrent activate and cancel of one version: one wins, the other 409s, the locks follow the winner', async () => {
    const s = await scenario();
    const g = await s.createG();
    const [activate, cancel] = await Promise.allSettled([
      agreements.activate(s.school, g.id, { version: g.version } as any, s.ctx),
      agreements.cancel(s.school, g.id, { version: g.version, reason: 'race' } as any, s.ctx),
    ]);
    const outcomes = [activate.status, cancel.status].sort();
    expect(outcomes).toEqual(['fulfilled', 'rejected']);
    const loser = [activate, cancel].find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(['CONCURRENT_UPDATE', 'AGREEMENT_INVALID_TRANSITION']).toContain(codeOf(loser.reason));
    const stored = await row(EntityKeyBuilder.agreement(s.school, g.id));
    const lock = await row(EntityKeyBuilder.agreementActiveLock(s.school, s.a1));
    if (stored!.status === 'active') expect(lock?.agreementId).toBe(g.id);
    else expect(lock).toBeUndefined();
  });

  it('T26 [FIN-AG.1] a BS date typed as AD is refused with AGREEMENT_DATE_OUT_OF_RANGE and nothing is written', async () => {
    const s = await scenario();
    await expect(s.createG({ effectiveFrom: '2083-07-23', effectiveTo: '2083-12-30' })).rejects.toMatchObject({
      response: { code: 'AGREEMENT_DATE_OUT_OF_RANGE' },
    });
    expect(await rowsWithPrefix(`AGREEMENT#${s.school}#`)).toEqual([]);
    expect(await rowsWithPrefix(`AGREEMENT_MEMBER#${s.school}#`)).toEqual([]);
  });

  it('T26 [FIN-AG.1] a draft stored with BS-typed dates cannot activate; its title can still be fixed', async () => {
    const s = await scenario();
    const draft = await s.createG();
    await restampDates(s, draft, '2083-07-23', '2083-12-30');
    await expect(agreements.activate(s.school, draft.id, { version: draft.version } as any, s.ctx)).rejects.toMatchObject({
      response: { code: 'AGREEMENT_DATE_OUT_OF_RANGE', field: 'effectiveFrom' },
    });
    expect(await row(EntityKeyBuilder.agreementActiveLock(s.school, s.a1))).toBeUndefined();
    await expect(agreements.update(s.school, draft.id, { version: draft.version, title: 'Dates to fix' } as any, s.ctx))
      .resolves.toMatchObject({ title: 'Dates to fix' });
  });

  // ── T32–T33: statement, receipt, flag off ───────────────────────────────

  it('T32 statement and receipt show the posted agreement invoice and the payment, never agreement totals', async () => {
    const s = await scenario();
    await s.activeG();
    const inv = await s.bill(s.a1, [s.tuition, s.transport], 'Kartik 2083');
    const payment = await payments.recordManualPayment(s.school, { invoiceId: inv.id, gateway: 'cash', amount: 2900 } as any, s.ctx);
    await s.books(s.a1);

    const account = await row(EntityKeyBuilder.billingAccount(s.school, s.a1));
    const statement = await statements.getStatement(s.school, account!.accountId, s.ctx);
    expect(statement.lines.map((l: any) => [l.entryType, l.debit, l.credit])).toEqual([
      ['invoice', 12900, 0],
      ['payment', 0, 2900],
    ]);
    expect(statement.closingBalance).toBe(account!.balance);
    expect(statement.closingBalance).toBe(10000);
    const receipt = await payments.getReceipt(s.school, payment.id, s.ctx);
    expect(JSON.stringify(receipt)).toContain(inv.invoiceNumber);
    expect(JSON.stringify(receipt)).not.toContain('20000');
  });

  it('T33 with BILLING_AGREEMENTS_ENABLED=false generation prices at catalog; an issued agreement invoice stays payable', async () => {
    const s = await scenario();
    await s.activeG();
    const priced = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    process.env.BILLING_AGREEMENTS_ENABLED = 'false';
    try {
      const inv = await s.bill(s.a2, [s.tuition], 'Kartik 2083');
      expect(inv.grandTotal).toBe(18000);
      expect(inv.agreementId).toBeUndefined();
      await payments.recordManualPayment(s.school, { invoiceId: priced.id, gateway: 'cash', amount: 12000 } as any, s.ctx);
      expect((await row(EntityKeyBuilder.invoice(s.school, priced.id)))?.status).toBe('paid');
    } finally {
      delete process.env.BILLING_AGREEMENTS_ENABLED;
    }
    await s.books(s.a1, s.a2);
  });

  // ── T34: the FIN-AG.3 data report ───────────────────────────────────────

  async function report(s: Scenario) {
    const args = { table: TABLE, region: 'us-east-1', scope: { kind: 'school' as const, tenant: TENANT, school: s.school }, showIds: false };
    const lines: string[] = [];
    const out = await runAgreementsReport(doc, args, (l) => lines.push(l));
    expect(lines.join('\n')).not.toContain(s.school);
    return out.counts;
  }

  it('T34 S4 [FIN-AG.8]: cancel after billing — the catalog re-bill is refused while the agreement invoice is live, and the report stays clean', async () => {
    const s = await scenario();
    const g = await s.activeG();
    const priced = await s.bill(s.a1, [s.tuition], 'Kartik 2083');
    await agreements.cancel(s.school, g.id, { version: g.version, reason: 'family withdrew' } as any, s.ctx);
    // FIN-AG.8 refuses the catalog re-bill while the agreement invoice is
    // live. Once that invoice is cancelled the catalog invoice bills, and
    // nothing is under an agreement any more: the S4 state cannot be made
    // through the API (the rule itself is unit-tested in lib).
    await expect(s.bill(s.a1, [s.tuition], 'Mangsir 2083')).rejects.toMatchObject({ response: { code: 'FEE_PRICED_BY_AGREEMENT' } });
    await invoices.update(s.school, priced.id, { status: 'cancelled', reason: 'Re-billed at catalog' } as any, s.ctx);
    await s.bill(s.a1, [s.tuition], 'Mangsir 2083');
    await s.books(s.a1);
    expect(await report(s)).toEqual({
      AGREEMENT_DATE_OUT_OF_RANGE: 0,
      AGREEMENT_NEVER_PRICED: 0,
      CATALOG_LINE_UNDER_AGREEMENT: 0,
      AGREEMENT_LOCK_ORPHANED: 0,
    });
  });

  it('T34 S5: an active agreement dated in BS — out of range, never priced, and its catalog invoice found by the BS reading', async () => {
    const s = await scenario();
    const solo = { studentIds: [s.a1], terms: { agreementType: 'fixed_total', totalAmount: 12000, allocation: [{ studentId: s.a1, amount: 12000 }] } } as any;
    const g = await s.activeG(solo);
    await restampDates(s, g, '2082-04-01', '2083-03-31');
    const inv = await s.bill(s.a1, [s.tuition], 'Magh 2082', { issuedDate: '2026-01-15', dueDate: '2026-02-15' });
    expect(inv.agreementId).toBeUndefined();
    await s.books(s.a1);
    expect(await report(s)).toEqual({
      AGREEMENT_DATE_OUT_OF_RANGE: 1,
      AGREEMENT_NEVER_PRICED: 1,
      CATALOG_LINE_UNDER_AGREEMENT: 1,
      AGREEMENT_LOCK_ORPHANED: 0,
    });
  });

  it('T34 S6: a standard draft issued after activation — one CATALOG_LINE_UNDER_AGREEMENT, and the agreement never priced', async () => {
    const s = await scenario();
    const draft = await s.bill(s.a1, [s.tuition], 'Kartik 2083', { autoIssue: false });
    const g = await s.createG({ studentIds: [s.a1], terms: { agreementType: 'fixed_total', totalAmount: 9000, allocation: [{ studentId: s.a1, amount: 9000 }] } } as any);
    await agreements.activate(s.school, g.id, { version: g.version, acknowledgeOpenInvoices: true } as any, s.ctx);
    await expect(invoices.issue(s.school, draft.id, s.ctx)).rejects.toMatchObject({ response: { code: 'AGREEMENT_COVERS_DRAFT' } });
    // FIN-AG.7: only the override issues it now; the report still flags it.
    await invoices.issue(s.school, draft.id, s.ctx, { overrideAgreement: true, overrideReason: 'Family asked for catalog billing' });
    await s.books(s.a1);
    expect(await report(s)).toEqual({
      AGREEMENT_DATE_OUT_OF_RANGE: 0,
      AGREEMENT_NEVER_PRICED: 1,
      CATALOG_LINE_UNDER_AGREEMENT: 1,
      AGREEMENT_LOCK_ORPHANED: 0,
    });
  });

  it('[FIN-AG.7/12] an overridden draft issue writes its audit row and period claims in the issuing transaction', async () => {
    const s = await scenario();
    const draft = await s.bill(s.a1, [s.tuition], 'Kartik 2083', { autoIssue: false });
    // A draft from before period claims existed: no claim rows, no claim keys.
    for (const claim of await rowsWithPrefix(`INVOICE_PERIOD#${s.school}#${s.a1}#`)) {
      await doc.send(new DeleteCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: claim.entityKey } }));
    }
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.invoice(s.school, draft.id) },
      UpdateExpression: 'REMOVE periodClaimKeys',
    }));
    const g = await s.createG({ studentIds: [s.a1], terms: { agreementType: 'fixed_total', totalAmount: 9000, allocation: [{ studentId: s.a1, amount: 9000 }] } } as any);
    await agreements.activate(s.school, g.id, { version: g.version, acknowledgeOpenInvoices: true } as any, s.ctx);
    await invoices.issue(s.school, draft.id, s.ctx, { overrideAgreement: true, overrideReason: 'Family asked for catalog billing' });

    const stored = await row(EntityKeyBuilder.invoice(s.school, draft.id));
    expect(stored).toMatchObject({ status: 'issued', periodClaimKeys: [expect.stringContaining(`INVOICE_PERIOD#${s.school}#${s.a1}#`)] });
    expect(await row(stored!.periodClaimKeys[0])).toMatchObject({ invoiceId: draft.id });
    const audit = (await rowsWithPrefix(`AGREEMENT_AUDIT#${s.school}#${g.id}#`)).filter((r) => r.action === 'overridden');
    expect(audit).toEqual([expect.objectContaining({ invoiceId: draft.id, reason: 'Family asked for catalog billing' })]);
    await s.books(s.a1);
  });

  it('T34 a lock left behind by an agreement that is no longer active is reported once per student', async () => {
    const s = await scenario();
    const g = await s.activeG();
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.agreement(s.school, g.id) },
      UpdateExpression: 'SET #st = :c',
      ExpressionAttributeNames: { '#st': 'status' },
      ExpressionAttributeValues: { ':c': 'cancelled' },
    }));
    expect(await report(s)).toEqual({
      AGREEMENT_DATE_OUT_OF_RANGE: 0,
      AGREEMENT_NEVER_PRICED: 0,
      CATALOG_LINE_UNDER_AGREEMENT: 0,
      AGREEMENT_LOCK_ORPHANED: 2,
    });
  });
});
