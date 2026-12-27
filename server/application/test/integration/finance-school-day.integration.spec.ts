/**
 * One cashier's day, at the hours where the school's day and the UTC day differ:
 * 9 PM in Texas is already tomorrow in UTC, 1 AM in Kathmandu is still
 * yesterday. The payment form sends the day as `YYYY-MM-DD`.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { EntityKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';

jest.mock('../../microservices/finance/src/common/flags/finance-flags', () => {
  const real = jest.requireActual('../../microservices/finance/src/common/flags/finance-flags');
  return { ...real, financeFlagOn: async (key: string) => key === 'finPageReads', financeSwitchOn: async () => false };
});

import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { DashboardService } from '../../microservices/finance/src/dashboard/dashboard.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { DrawerClosesService } from '../../microservices/finance/src/payments/drawer-closes.service';
import { PaymentsSummaryService } from '../../microservices/finance/src/payments/payments-summary.service';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110d4';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220d4';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555550d4';
const STUDENTS = ['cccccccc-3333-4333-8333-0000000000a1', 'cccccccc-3333-4333-8333-0000000000a2'];
const admin = { tenantId: TENANT, userId: 'cashier-1', email: 'cashier@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;

describe.each([
  { zone: 'America/Chicago', at: '2026-10-16T02:00:00Z', day: '2026-10-15', dayBefore: '2026-10-14' },
  { zone: 'Asia/Kathmandu', at: '2026-10-14T19:15:00Z', day: '2026-10-15', dayBefore: '2026-10-14' },
])('a day at the counter in $zone (DynamoDB Local)', ({ zone, at, day, dayBefore }) => {
  const TABLE = `edforge-finance-day-${zone.replace('/', '-')}-${Date.now()}`;
  let raw: DynamoDBClient;
  let ddb: DynamoDBClientService;
  let payments: PaymentsService;
  let tiles: PaymentsSummaryService;
  let drawer: DrawerClosesService;
  let dashboard: DashboardService;
  const taken: any[] = [];

  beforeAll(async () => {
    // Only the clock is pinned; timers stay real for DynamoDB Local.
    jest.useFakeTimers({
      now: new Date(at),
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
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
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);


    const info = (studentId: string) => ({ studentId, schoolId: SCHOOL, firstName: 'Sample', lastName: `Student ${STUDENTS.indexOf(studentId) + 1}`, gradeLevel: '5' });
    const identity = financeIdentityStub({
      getTenantTimezone: jest.fn().mockResolvedValue(zone),
      getStudentInfo: jest.fn(async (studentId: string) => info(studentId)),
      getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map(STUDENTS.map((s) => [s, info(s)]))),
      getTenantCurrency: jest.fn().mockResolvedValue('USD'),
      getSchoolName: jest.fn().mockResolvedValue('Sample School'),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: '2026-27', startDate: '2026-08-01', endDate: '2027-06-30', isCurrent: true }]),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: unknown) => u) } as any;
    const calendar = { getCurrency: jest.fn().mockResolvedValue('USD'), getSettings: jest.fn().mockResolvedValue(null), getCalendarSystem: jest.fn().mockResolvedValue('gregorian') } as any;
    const fees = new FeeStructuresService(ddb, events, identity);
    const accounts = new StudentAccountsService(ddb, identity);
    const sequence = new SequenceService();
    const invoices = new InvoicesService(ddb, events, identity, calendar, sequence, fees, accounts, logo);
    payments = new PaymentsService(
      ddb, events, sequence, invoices, accounts,
      { hasAdapter: jest.fn().mockReturnValue(false) } as any,
      { getEntity: jest.fn().mockResolvedValue(null) } as any,
      identity, logo,
    );
    tiles = new PaymentsSummaryService(ddb, identity);
    drawer = new DrawerClosesService(ddb, identity);
    dashboard = new DashboardService(ddb, identity, calendar);

    const fee = await fees.create(SCHOOL, {
      name: 'Tuition', feeType: 'tuition', amount: 100, frequency: 'one_time', academicYear: '2026-27', academicYearId: YEAR_ID,
      currency: 'USD', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [],
    } as any, admin);
    const run = await invoices.generateBulk(SCHOOL, {
      selectionMode: 'students', studentIds: STUDENTS, feeStructureIds: [fee.id],
      academicYear: '2026-27', academicYearId: YEAR_ID, billingPeriod: 'Term 1', dueDate: '2026-11-01', notes: 'Term 1',
    } as any, admin);
    expect(run.errors).toEqual([]);
    await invoices.bulkIssue(SCHOOL, run.invoiceIds, admin);
    for (const [i, studentId] of STUDENTS.entries()) {
      const bill = (await invoices.list(SCHOOL, admin, { studentId } as any)).items[0]!;
      taken.push(await payments.recordManualPayment(SCHOOL, { invoiceId: bill.id, amount: 100, gateway: 'cash', paidDate: day, idempotencyKey: `day-${i}` } as any, admin));
    }
  }, 60_000);

  afterAll(async () => {
    await raw?.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw?.destroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const pastDayClose = async (paymentId: string) => {
    const client = await ddb.getClient(TENANT, 't');
    const row = await ddb.getItem<any>(client, TENANT, EntityKeyBuilder.payment(SCHOOL, paymentId));
    return payments.isPastDayClose(client, SCHOOL, row!, admin);
  };
  const completedOn = async (on: string) => (await tiles.getSummary(SCHOOL, admin, { from: on, to: on })).completed;

  it('lists and totals the money on the day it was taken, not the day before', async () => {
    expect((await payments.listKeptOnDay(SCHOOL, day, zone, admin, 10)).length).toBe(2);
    expect(await payments.listKeptOnDay(SCHOOL, dayBefore, zone, admin, 10)).toEqual([]);
    expect(await completedOn(day)).toMatchObject({ count: 2, amount: 200 });
    expect(await completedOn(dayBefore)).toMatchObject({ count: 0, amount: 0 });
    expect(((await dashboard.getSummary(SCHOOL, admin, { academicYear: '2026-27' } as any)) as any).cashToday.total).toBe(200);
  });

  it('lets the cashier void the same day, then closes the drawer on what is left', async () => {
    expect(await pastDayClose(taken[1].id)).toBe(false);
    await payments.voidPayment(SCHOOL, taken[1].id, 'Made-up void', admin);
    const close = await drawer.close(SCHOOL, { day, countedCash: 100 }, admin);
    expect(close).toMatchObject({ expectedCash: 100, difference: 0 });
    expect(await pastDayClose(taken[0].id)).toBe(true);
  });
});
