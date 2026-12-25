/** A student who has moved to another school: the old school still settles their bills, and bills nothing new. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';

jest.mock('../../microservices/finance/src/common/flags/finance-flags', () => {
  const real = jest.requireActual('../../microservices/finance/src/common/flags/finance-flags');
  const on = new Set(['finCheques', 'finPageReads']);
  return { ...real, financeFlagOn: async (key: string) => on.has(key), financeSwitchOn: async (key: string) => key === 'finChargeAdjustments' };
});

import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { CreditNotesService } from '../../microservices/finance/src/credit-notes/credit-notes.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';

import { EnrollmentBillingService } from '../../microservices/finance/src/webhooks/enrollment-billing.service';
import { ProRateService } from '../../microservices/finance/src/common/services/pro-rate.service';
import { RefundsService } from '../../microservices/finance/src/refunds/refunds.service';
import { assertBooks } from './finance-books';
import { BulkInvoiceGenerateWorker } from '../../microservices/finance/src/bulk-ops/workers/bulk-invoice-generate.worker';
import { DdbSchoolLock } from '../../microservices/finance/src/bulk-ops/util/ddb-school-lock';
import { FinanceJobsService } from '../../microservices/finance/src/bulk-ops/finance-jobs.service';
import { FinanceAuditService } from '../../microservices/finance/src/common/services/finance-audit.service';
import { DiscountRulesService } from '../../microservices/finance/src/discount-rules/discount-rules.service';
import { InstalmentPlansService } from '../../microservices/finance/src/instalment-plans/instalment-plans.service';
import { MoneyRequestsService } from '../../microservices/finance/src/money-requests/money-requests.service';
const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-moved-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110e5';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220e5';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555550e5';
const admin = { tenantId: TENANT, userId: 'admin-1', email: 'admin@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;
const NEW_SCHOOL = 'ffffffff-6666-4666-8666-6666666660e5';
const moved = new Set<string>();
const day = (n: number) => {
  const d = new Date(`${localIsoDate(STUB_TIME_ZONE)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('a student who has moved to another school (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let accounts: StudentAccountsService;
  let credits: CreditNotesService;
  let refunds: RefundsService;
  let enrolments: EnrollmentBillingService;
  let feeId: string;
  let admissionId: string;
  let n = 0;
  let jobs: FinanceJobsService;
  let generateWorker: (lockClockAheadMs?: number) => BulkInvoiceGenerateWorker;
  let requests: MoneyRequestsService;
  const students: string[] = [];

  beforeAll(async () => {
    process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true';
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    const gsi = (i: number) => ({
      IndexName: `GSI${i}`,
      KeySchema: [{ AttributeName: `gsi${i}pk`, KeyType: 'HASH' as const }, { AttributeName: `gsi${i}sk`, KeyType: 'RANGE' as const }],
      Projection: { ProjectionType: 'ALL' as const },
    });
    await raw.send(new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: ['tenantId', 'entityKey', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk'].map((a) => ({ AttributeName: a, AttributeType: 'S' as const })),
      GlobalSecondaryIndexes: [gsi(1), gsi(2)],
    }));
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);

    const info = (studentId: string) => ({ studentId, schoolId: moved.has(studentId) ? NEW_SCHOOL : SCHOOL, firstName: 'Made-up', lastName: 'Student', gradeLevel: '5' });
    const identity = financeIdentityStub({
      getStudentInfo: jest.fn(async (studentId: string) => info(studentId)),
      getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
      getStudentClassSections: jest.fn().mockResolvedValue(new Map()),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: '2083', startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true }]),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: unknown) => u) } as any;
    const settings = { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null), getCalendarSystem: jest.fn().mockResolvedValue('bikram_sambat') } as any;
    const fees = new FeeStructuresService(ddb, events, identity);
    accounts = new StudentAccountsService(ddb, identity);
    const sequence = new SequenceService();
    invoices = new InvoicesService(ddb, events, identity, settings, sequence, fees, accounts, logo);
    payments = new PaymentsService(
      ddb, events, sequence, invoices, accounts,
      { hasAdapter: jest.fn().mockReturnValue(false) } as any,
      { getEntity: jest.fn().mockResolvedValue(null) } as any,
      identity, logo,
    );
    credits = new CreditNotesService(ddb, events, identity, invoices);
    refunds = new RefundsService(ddb, payments, identity);
    enrolments = new EnrollmentBillingService(fees, invoices, accounts, new ProRateService(), events, identity);
    admissionId = (await fees.create(SCHOOL, {
      name: 'Admission', feeType: 'admission', amount: 2_000, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], autoApplyOnEnrollment: true,
    } as any, admin)).id;
    feeId = (await fees.create(SCHOOL, {
      name: 'Tuition', feeType: 'tuition', amount: 10_000, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [],
    } as any, admin)).id;
    const audit = new FinanceAuditService(ddb);
    jobs = new FinanceJobsService(ddb, audit);
    generateWorker = (lockClockAheadMs = 0) => new BulkInvoiceGenerateWorker(
      jobs, invoices, sequence, identity, fees, settings, ddb,
      new DdbSchoolLock(ddb, { now: () => Date.now() + lockClockAheadMs, waitMs: 0 }),
    );
    const plans = new InstalmentPlansService(ddb, identity, audit);
    requests = new MoneyRequestsService(ddb, identity, credits, invoices, payments, plans, new DiscountRulesService(ddb, events, identity));
  }, 60_000);

  afterAll(async () => {
    await raw?.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw?.destroy();
    delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    jest.restoreAllMocks();
  });

  const newStudent = () => {
    const id = `cccccccc-3333-4333-8333-${String(++n).padStart(12, '0')}`;
    students.push(id);
    return id;
  };
  const run = (studentIds: string[], period: string) => invoices.generateBulk(SCHOOL, {
    selectionMode: 'students', studentIds, feeStructureIds: [feeId],
    academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: period, dueDate: day(10), notes: period,
  } as any, admin);
  const billsOf = async (studentId: string) => (await invoices.list(SCHOOL, admin, { studentId } as any)).items as any[];
  const account = async (studentId: string) => (await accounts.list(SCHOOL, admin, { studentId } as any)).items[0] as any;
  const books = (studentId: string) => assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId });
  /** A student with one issued bill of 10,000. */
  const billed = async () => {
    const studentId = newStudent();
    const r = await run([studentId], 'Term 1');
    await invoices.bulkIssue(SCHOOL, r.invoiceIds, admin);
    return { studentId, invoiceId: r.invoiceIds[0]! };
  };
  const cash = (invoiceId: string, amount: number, idempotencyKey?: string) =>
    payments.recordManualPayment(SCHOOL, { invoiceId, amount, gateway: 'cash', idempotencyKey } as any, admin);
  const uuid = () => randomUUID();

  it('pays, voids and refunds old bills at the old school, and makes no new one', async () => {
    const a = await billed();
    const b = await billed();
    moved.add(a.studentId);
    moved.add(b.studentId);

    const part = await cash(a.invoiceId, 4_000, uuid());
    await payments.voidPayment(SCHOOL, part.id, 'Made-up void', admin);
    const full = await cash(a.invoiceId, 10_000, uuid());
    await payments.refund(SCHOOL, full.id, { amount: 3_000, reason: 'Made-up', mode: 'return_money', idempotencyKey: uuid() } as any, admin);
    expect((await account(a.studentId)).balance).toBe(3_000);
    await books(a.studentId);

    await cash(b.invoiceId, 10_000, uuid());
    expect((await account(b.studentId)).balance).toBe(0);
    await books(b.studentId);

    await expect(invoices.generate(SCHOOL, {
      studentId: b.studentId, feeStructureIds: [admissionId], academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: 'Term 2', dueDate: day(10),
    } as any, admin)).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_IN_SCHOOL' } });
  });
});
