/**
 * One made-up school term, read back through every Finance read a page uses.
 * The reads must agree: what one page calls billed, kept, still out or late,
 * every other page calls the same.
 *
 *   Asha   pays in full in cash
 *   Bikram gets 500 off the bill and pays part
 *   Chhiring pays by cheque, not yet cleared
 *   Dipa   gets a credit of 1,000, pays 11,000, then 500 is refunded
 *   Elan   pays in full, and the payment is voided
 *
 * Every bill is past its due date, so anyone still owing is late.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';

jest.mock('../../microservices/finance/src/common/flags/finance-flags', () => {
  const real = jest.requireActual('../../microservices/finance/src/common/flags/finance-flags');
  const on = new Set(['finCheques', 'finPageReads', 'finOwedBySection']);
  return { ...real, financeFlagOn: async (key: string) => on.has(key), financeSwitchOn: async (key: string) => key === 'finChargeAdjustments' };
});

import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { CreditNotesService } from '../../microservices/finance/src/credit-notes/credit-notes.service';
import { DashboardService } from '../../microservices/finance/src/dashboard/dashboard.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { PaymentsSummaryService } from '../../microservices/finance/src/payments/payments-summary.service';
import { DrawerClosesService } from '../../microservices/finance/src/payments/drawer-closes.service';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { StatementsService } from '../../microservices/finance/src/statements/statements.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-story-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110b2';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220b2';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555550b2';
const id = (n: number) => `cccccccc-3333-4333-8333-${String(n).padStart(12, '0')}`;
const NAMES = ['Asha', 'Bikram', 'Chhiring', 'Dipa', 'Elan'] as const;
const STUDENTS = Object.fromEntries(NAMES.map((n, i) => [n, id(i + 1)])) as Record<(typeof NAMES)[number], string>;

const admin = { tenantId: TENANT, userId: 'admin-1', email: 'admin@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;
const daysFromToday = (n: number) => {
  const d = new Date(`${localIsoDate(STUB_TIME_ZONE)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** What the term adds up to, worked by hand. */
const TRUTH = {
  billed: 58_500, // 5 × 12,000, less Dipa's 1,000 credit and Bikram's 500 off
  kept: 39_500, // 12,000 + 5,000 + 12,000 + 11,000 − 500
  stillOut: 19_000,
  owes: { Asha: 0, Bikram: 6_500, Chhiring: 0, Dipa: 500, Elan: 12_000 } as Record<string, number>,
  late: ['Bikram', 'Dipa', 'Elan'],
};

describe('one term, every Finance read (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let dashboard: DashboardService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let accounts: StudentAccountsService;
  let statements: StatementsService;
  let tiles: PaymentsSummaryService;
  let drawer: DrawerClosesService;
  const taken: Record<string, any> = {};

  beforeAll(async () => {
    process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true';
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    const gsi = (n: number) => ({
      IndexName: `GSI${n}`,
      KeySchema: [{ AttributeName: `gsi${n}pk`, KeyType: 'HASH' as const }, { AttributeName: `gsi${n}sk`, KeyType: 'RANGE' as const }],
      Projection: { ProjectionType: 'ALL' as const },
    });
    await raw.send(new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: ['tenantId', 'entityKey', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk'].map((n) => ({ AttributeName: n, AttributeType: 'S' as const })),
      GlobalSecondaryIndexes: [gsi(1), gsi(2)],
    }));
    const doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);

    const info = (studentId: string) => ({
      studentId, schoolId: SCHOOL, firstName: NAMES.find((n) => STUDENTS[n] === studentId)!, lastName: 'Sample', gradeLevel: '5',
    });
    const identity = financeIdentityStub({
      getStudentInfo: jest.fn(async (studentId: string) => info(studentId)),
      getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map(NAMES.map((n) => [STUDENTS[n], info(STUDENTS[n])]))),
      getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
      getStudentClassSections: jest.fn().mockResolvedValue(new Map(NAMES.map((n) => [STUDENTS[n], 'A']))),
      getSchoolName: jest.fn().mockResolvedValue('Sample School'),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: '2083', startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true }]),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: unknown) => u) } as any;
    const fees = new FeeStructuresService(ddb, events, identity);
    accounts = new StudentAccountsService(ddb, identity);
    const sequence = new SequenceService();
    invoices = new InvoicesService(
      ddb, events, identity,
      { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null), getCalendarSystem: jest.fn().mockResolvedValue('bikram_sambat') } as any,
      sequence, fees, accounts, logo,
    );
    payments = new PaymentsService(
      ddb, events, sequence, invoices, accounts,
      { hasAdapter: jest.fn().mockReturnValue(false) } as any,
      { getEntity: jest.fn().mockResolvedValue(null) } as any,
      identity, logo,
    );
    statements = new StatementsService(ddb, accounts, identity, logo);
    tiles = new PaymentsSummaryService(ddb, identity);
    drawer = new DrawerClosesService(ddb, identity);
    const credits = new CreditNotesService(ddb, events, identity, invoices);
    dashboard = new DashboardService(ddb, identity, { getCalendarSystem: jest.fn().mockResolvedValue('bikram_sambat') } as any);

    const feeIds: string[] = [];
    for (const [name, amount] of [['Tuition', 10_000], ['Transport', 2_000]] as const) {
      const fee = await fees.create(SCHOOL, {
        name, feeType: name.toLowerCase(), amount, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
        currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [],
      } as any, admin);
      feeIds.push(fee.id);
    }
    const run = await invoices.generateBulk(SCHOOL, {
      selectionMode: 'students', studentIds: Object.values(STUDENTS), feeStructureIds: feeIds,
      academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: 'Term 1', dueDate: daysFromToday(-10), notes: 'Term 1',
    } as any, admin);
    expect(run.errors).toEqual([]);
    await invoices.bulkIssue(SCHOOL, run.invoiceIds, admin);
    const billOf: Record<string, string> = {};
    for (const name of NAMES) billOf[name] = (await invoices.list(SCHOOL, admin, { studentId: STUDENTS[name] } as any)).items[0]!.id;

    const credit = await credits.create(SCHOOL, {
      studentId: STUDENTS.Dipa, amount: 1_000, type: 'scholarship', description: 'Made-up sibling credit', effectiveDate: daysFromToday(0),
    } as any, admin);
    await credits.apply(SCHOOL, credit.id, { invoiceId: billOf.Dipa!, amount: 1_000 } as any, admin);

    await invoices.adjustCharge(SCHOOL, billOf.Bikram!, { amount: 500, reason: 'Made-up discount', idempotencyKey: 'story-discount' } as any, admin);

    const pay = async (name: (typeof NAMES)[number], amount: number, gateway: 'cash' | 'cheque') => {
      taken[name] = await payments.recordManualPayment(SCHOOL, {
        invoiceId: billOf[name], amount, gateway, idempotencyKey: `story-${name}`,
        ...(gateway === 'cheque' ? { chequeNumber: '000123', bankName: 'Sample Bank', chequeDate: daysFromToday(0) } : {}),
      } as any, admin);
    };
    await pay('Asha', 12_000, 'cash');
    await pay('Bikram', 5_000, 'cash');
    await pay('Chhiring', 12_000, 'cheque');
    await pay('Dipa', 11_000, 'cash');
    await pay('Elan', 12_000, 'cash');
    await payments.refund(SCHOOL, taken.Dipa.id, { amount: 500, reason: 'Made-up refund', idempotencyKey: 'story-refund', mode: 'return_money' }, admin);
    await payments.voidPayment(SCHOOL, taken.Elan.id, 'Made-up void', admin);
    taken.billOf = billOf;
  }, 60_000);

  afterAll(async () => {
    await raw?.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw?.destroy();
    delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    jest.restoreAllMocks();
  });

  const names = [...NAMES];
  const owes = (n: string) => TRUTH.owes[n];
  const sum = (xs: number[]) => xs.reduce((a, b) => a + Math.round(b * 100), 0) / 100;
  const summary = () => dashboard.getSummary(SCHOOL, admin, { academicYear: '2083' } as any);
  const account = async (n: string) => (await accounts.list(SCHOOL, admin, { studentId: STUDENTS[n as keyof typeof STUDENTS] } as any)).items[0] as any;
  const bill = async (n: string) => (await invoices.listForStudents(SCHOOL, [STUDENTS[n as keyof typeof STUDENTS]], admin, {})).items[0] as any;
  const paymentRows = async () => (await payments.listBySchool(SCHOOL, admin, {})).items as any[];

  it('Overview and Collections (the summary read) match the term', async () => {
    const d = (await summary()) as any;
    expect({ billed: d.totalInvoiced, kept: d.totalCollected, stillOut: d.outstanding, late: d.overdue }).toEqual({
      billed: TRUTH.billed, kept: TRUTH.kept, stillOut: TRUTH.stillOut, late: TRUTH.stillOut,
    });
    expect(d.invoicesByStatus.overdue).toBe(TRUTH.late.length);
    expect(d.months.map((m: any) => [m.billed, m.paidOnBills])).toEqual([[TRUTH.billed, TRUTH.kept]]);
    expect(d.stillOutByMonth.map((m: any) => [m.bills, m.daysLate])).toEqual([[TRUTH.late.length, 10]]);
    expect(d.cashToday.total).toBe(TRUTH.kept);
    expect(sum(Object.values(d.paymentsByGatewayAmount) as number[])).toBe(TRUTH.kept);
    expect(d.chequesNotCleared).toEqual({ count: 1, amount: 12_000 });
  });

  it('the class table adds up to the same term, whole and split by fee', async () => {
    const whole = (await summary()) as any;
    expect(sum(whole.bySection.map((r: any) => r.totalInvoiced))).toBe(TRUTH.billed);
    expect(sum(whole.bySection.map((r: any) => r.outstanding))).toBe(TRUTH.stillOut);
    const fees = await Promise.all(['tuition', 'transport'].map((feeType) => dashboard.getSummary(SCHOOL, admin, { academicYear: '2083', feeType } as any) as Promise<any>));
    expect(sum(fees.flatMap((f) => f.bySection.map((r: any) => r.totalInvoiced)))).toBe(TRUTH.billed);
    expect(sum(fees.flatMap((f) => f.bySection.map((r: any) => r.outstanding)))).toBe(TRUTH.stillOut);
  });

  it('the bill list’s totals say the same', async () => {
    const t = (await invoices.totals(SCHOOL, admin, { academicYear: '2083' } as any)) as any;
    expect({ billed: t.billed, kept: t.collected, stillOut: t.owed, late: t.late.count, lateOwed: t.late.owed }).toEqual({
      billed: TRUTH.billed, kept: TRUTH.kept, stillOut: TRUTH.stillOut, late: TRUTH.late.length, lateOwed: TRUTH.stillOut,
    });
  });

  it('Accounts names the same late students, owing the same', async () => {
    const rows = await Promise.all(names.map(account));
    expect(Object.fromEntries(rows.map((r, i) => [names[i], r.balance]))).toEqual(TRUTH.owes);
    expect(names.filter((_, i) => rows[i].overdueAmount > 0)).toEqual(TRUTH.late);
    const s = (await accounts.getSummary(SCHOOL, admin, {} as any)) as any;
    expect({ owed: s.totalOutstanding, late: s.accounts.late, owes: s.accounts.owes }).toEqual({ owed: TRUTH.stillOut, late: 3, owes: 3 });
  });

  it('Payments adds up to the money kept, and marks the cheque as not cleared', async () => {
    const rows = await paymentRows();
    const kept = rows.filter((p) => p.status !== 'cancelled');
    expect(sum(kept.map((p) => p.amount - sum((p.refunds ?? []).map((r: any) => r.amount))))).toBe(TRUTH.kept);
    expect(rows.filter((p) => p.clearance === 'pending').map((p) => p.amount)).toEqual([12_000]);
  });

  it.each(names)('%s: the statement, the parent’s bill and the account agree', async (n) => {
    const [a, b] = await Promise.all([account(n), bill(n)]);
    const st = (await statements.getStatement(SCHOOL, a.id, admin)) as any;
    expect([st.closingBalance, b.amountDue]).toEqual([owes(n), owes(n)]);
    expect(b.isOverdue).toBe(TRUTH.late.includes(n));
    if (owes(n) > 0) {
      expect(a.oldestDueDate).toBe(b.dueDate);
      expect(a.daysLate).toBe(10);
    }
  });

  it.each(names)('%s: the receipt matches the payment and its bill', async (n) => {
    const [r, b, rows] = await Promise.all([payments.getReceipt(SCHOOL, taken[n].id, admin) as Promise<any>, bill(n), paymentRows()]);
    const p = rows.find((row) => row.id === taken[n].id);
    expect([r.receiptNumber, r.invoiceNumber, r.amount, r.status]).toEqual([p.receiptNumber, b.invoiceNumber, p.amount, p.status]);
    expect(r.grandTotal).toBe(b.grandTotal);
    expect(r.refundedAmount ?? 0).toBe(sum((p.refunds ?? []).map((x: any) => x.amount)));
  });

  it('the Payments page tiles add up to the same money', async () => {
    const t = await tiles.getSummary(SCHOOL, admin);
    expect({ net: t.netCollected, refunded: t.totalRefunded, voided: t.voided.amount, truncated: t.truncated })
      .toEqual({ net: TRUTH.kept, refunded: 500, voided: 12_000, truncated: false });
  });

  it('the overdue ages add up to what is late', async () => {
    const d = (await summary()) as any;
    expect(sum(d.agingReport.map((b: any) => b.amount))).toBe(d.overdue);
  });

  it('the cashier’s drawer expects the cash that was taken less what went back', async () => {
    const d = await drawer.close(SCHOOL, { day: localIsoDate(STUB_TIME_ZONE), countedCash: 0 }, admin);
    expect(d.expectedCash).toBe(12_000 + 5_000 + 11_000 - 500);
  });

  // Differences that stand today. Each test starts to fail once its read is fixed; then it becomes `it`.
  it('the receipt of a cheque not yet cleared says so', async () => {
    const r = (await payments.getReceipt(SCHOOL, taken.Chhiring.id, admin)) as any;
    expect(r.clearance).toBe('pending');
  });

  it('the receipt of a bill with a credit shows the credit', async () => {
    const [r, b] = await Promise.all([payments.getReceipt(SCHOOL, taken.Dipa.id, admin) as Promise<any>, bill('Dipa')]);
    expect(r.amountCredited).toBe(b.amountCredited);
  });

  it.failing('DIFFERS: billed by fee adds up to billed', async () => {
    const d = (await summary()) as any;
    expect(sum(d.byFeeType.map((f: any) => f.totalAmount))).toBe(d.totalInvoiced);
  });
});
