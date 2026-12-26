/** A money write sent twice, at once or after a half-finished run, moves money once. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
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
import { DashboardService } from '../../microservices/finance/src/dashboard/dashboard.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';

import { EnrollmentBillingService } from '../../microservices/finance/src/webhooks/enrollment-billing.service';
import { ProRateService } from '../../microservices/finance/src/common/services/pro-rate.service';
import { RefundsService } from '../../microservices/finance/src/refunds/refunds.service';
import { assertBooks } from './finance-books';
const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-yearly-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110c3';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220c3';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555550c3';
const admin = { tenantId: TENANT, userId: 'admin-1', email: 'admin@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;
const day = (n: number) => {
  const d = new Date(`${localIsoDate(STUB_TIME_ZONE)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('a yearly fee asked for twice at once (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let accounts: StudentAccountsService;
  let dashboard: DashboardService;
  let credits: CreditNotesService;
  let refunds: RefundsService;
  let enrolments: EnrollmentBillingService;
  let feeId: string;
  let annualId: string;
  let termlyId: string;
  let n = 0;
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

    const info = (studentId: string) => ({ studentId, schoolId: SCHOOL, firstName: 'Made-up', lastName: 'Student', gradeLevel: '5' });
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
    dashboard = new DashboardService(ddb, identity, settings);
    enrolments = new EnrollmentBillingService(fees, invoices, accounts, new ProRateService(), events, identity);
    annualId = (await fees.create(SCHOOL, {
      name: 'Admission', feeType: 'admission', amount: 2_000, frequency: 'annual', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], autoApplyOnEnrollment: true,
    } as any, admin)).id;
    feeId = (await fees.create(SCHOOL, {
      name: 'Tuition', feeType: 'tuition', amount: 10_000, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [],
    } as any, admin)).id;
    termlyId = (await fees.create(SCHOOL, {
      name: 'Library', feeType: 'library', amount: 500, frequency: 'term', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [],
    } as any, admin)).id;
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
  const settle = async <T,>(calls: Array<Promise<T>>) => {
    const all = await Promise.allSettled(calls);
    return {
      ok: all.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])),
      refused: all.flatMap((r) => (r.status === 'rejected' ? [r.reason] : [])),
    };
  };
  const together = <T,>(times: number, call: () => Promise<T>) => settle(Array.from({ length: times }, call));
  const uuid = () => randomUUID();

  const enrolAs = (studentId: string, enrollmentId: string | undefined) => enrolments.handleEnrollment({
    tenantId: TENANT, schoolId: SCHOOL, studentId, gradeLevel: '5', academicYearId: YEAR_ID, enrollmentId,
    enrollmentType: 'new_admission', entrySource: 'admission', enrollmentDate: '2026-04-20',
  } as any, admin);
  const single = (studentId: string, feeStructureIds: string[], billingPeriod?: string) =>
    invoices.generate(SCHOOL, { studentId, feeStructureIds, academicYear: '2083', academicYearId: YEAR_ID, billingPeriod, dueDate: day(10) } as any, admin);
  const bulk = (studentId: string, feeStructureIds: string[], billingPeriod?: string) => invoices.generateBulk(SCHOOL, {
    selectionMode: 'students', studentIds: [studentId], feeStructureIds, academicYear: '2083', academicYearId: YEAR_ID, billingPeriod, dueDate: day(10),
  } as any, admin);
  /** How many of the student's live bills charge `feeId`. */
  const charges = async (studentId: string, id: string) =>
    (await billsOf(studentId)).filter((b) => b.status !== 'cancelled' && (b.lineItems ?? []).some((l: any) => l.feeStructureId === id)).length;

  const cases: Array<[string, (s: string, id: string) => Array<() => Promise<unknown>>]> = [
    ['double submit with no billing period', (s, id) => [() => single(s, [id]), () => single(s, [id])]],
    ['double submit with a billing period', (s, id) => [() => single(s, [id], 'Term 1'), () => single(s, [id], 'Term 1')]],
    ['two bulk runs, same label', (s, id) => [() => bulk(s, [id], 'Term 1'), () => bulk(s, [id], 'Term 1')]],
    ['two bulk runs, no label', (s, id) => [() => bulk(s, [id]), () => bulk(s, [id])]],
    ['two bulk runs, different labels', (s, id) => [() => bulk(s, [id], 'Term 1'), () => bulk(s, [id], 'Yearly')]],
    ['two single bills, different labels', (s, id) => [() => single(s, [id], 'Term 1'), () => single(s, [id], 'Yearly')]],
    ['enrolment twice, same id', (s) => [() => enrolAs(s, `e-${s}`), () => enrolAs(s, `e-${s}`)]],
    ['enrolment twice, two ids', (s) => [() => enrolAs(s, `e1-${s}`), () => enrolAs(s, `e2-${s}`)]],
    ['enrolment twice, no id', (s) => [() => enrolAs(s, undefined), () => enrolAs(s, undefined)]],
    ['enrolment while a bulk run bills the fee', (s, id) => [() => enrolAs(s, `e-${s}`), () => bulk(s, [id], 'Term 1')]],
    ['enrolment while a single bill is made', (s, id) => [() => enrolAs(s, `e-${s}`), () => single(s, [id])]],
  ];

  it.each(cases)('at once: %s', async (_name, calls) => {
    const id = annualId;
    const results: number[] = [];
    for (let i = 0; i < 5; i++) {
      const s = newStudent();
      await Promise.allSettled(calls(s, id).map((c) => c()));
      results.push(await charges(s, id));
    }
    expect(results).toEqual([1, 1, 1, 1, 1]);
  });

  it.each(cases)('one after the other: %s', async (_name, calls) => {
    const s = newStudent();
    for (const c of calls(s, annualId)) await c().catch(() => undefined);
    expect(await charges(s, annualId)).toBe(1);
  });

  it('a cancelled yearly bill can be made again', async () => {
    const s = newStudent();
    const first = (await single(s, [annualId])) as any;
    await invoices.update(SCHOOL, first.id, { status: 'cancelled', reason: 'Made-up' } as any, admin);
    await single(s, [annualId]);
    expect(await charges(s, annualId)).toBe(1);
  });

  it('a fee for each term is still billed each term, and an annual fee beside it once', async () => {
    const s = newStudent();
    await single(s, [termlyId, annualId], 'Term 1');
    await single(s, [termlyId], 'Term 2');
    expect(await charges(s, termlyId)).toBe(2);
    expect(await charges(s, annualId)).toBe(1);
  });
});
