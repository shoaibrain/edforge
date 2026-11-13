/**
 * The enrollment webhook on DynamoDB Local (Sprint 2 verification N2). Every
 * enrollment invoice bills the period "Enrollment", and its period claims made
 * a second enrollment in the same year fail the whole invoice. Now a
 * re-enrollment bills only the fees the first one did not, and a new year's
 * enrollment is billed again.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { ProRateService } from '../../microservices/finance/src/common/services/pro-rate.service';
import { EnrollmentBillingService } from '../../microservices/finance/src/webhooks/enrollment-billing.service';
import { assertBooks } from './finance-books';
import { financeAuditStub, financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-reenroll-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111111a6';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222222b6';
const STUDENT = 'cccccccc-3333-4333-8333-3333333333c6';
const YEAR_1 = 'eeeeeeee-5555-4555-8555-5555555555e6';
const YEAR_2 = 'eeeeeeee-5555-4555-8555-5555555555e7';
const ctx = { tenantId: TENANT, userId: 'operator-1', email: 'op@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;

describe('enrollment webhook re-enrollment on DynamoDB Local (verification N2)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let fees: FeeStructuresService;
  let billing: EnrollmentBillingService;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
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
      getStudentInfo: jest.fn(async (id: string) => ({ studentId: id, schoolId: SCHOOL, firstName: 'A', lastName: 'B', gradeLevel: '5' })),
      getSchoolName: jest.fn().mockResolvedValue('Reenroll School'),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getAcademicYears: jest.fn().mockResolvedValue([
        { yearId: YEAR_1, name: '2083', startDate: '2026-04-14', endDate: '2027-04-13' },
        { yearId: YEAR_2, name: '2084', startDate: '2027-04-14', endDate: '2028-04-12' },
      ]),
    });
    const events = financeEventsStub();
    fees = new FeeStructuresService(ddb, events, identity);
    const accounts = new StudentAccountsService(ddb, identity, financeAuditStub());
    const invoices = new InvoicesService(
      ddb,
      events,
      identity,
      { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null) } as any,
      new SequenceService(),
      fees,
      accounts,
      { optimize: jest.fn(async (u: any) => u) } as any,
    );
    billing = new EnrollmentBillingService(fees, invoices, accounts, new ProRateService(), events as any, identity);
  });

  afterAll(async () => {
    try { await raw?.send(new DeleteTableCommand({ TableName: TABLE })); } catch { /* best effort */ }
    raw?.destroy();
    jest.restoreAllMocks();
  });

  const createFee = (name: string, amount: number, year?: { id: string; label: string }) =>
    fees.create(
      SCHOOL,
      {
        name,
        feeType: 'admission',
        amount,
        currency: 'NPR',
        frequency: 'one_time',
        gradeLevels: [],
        autoApplyOnEnrollment: true,
        ...(year ? { academicYear: year.label, academicYearId: year.id } : {}),
      } as any,
      ctx,
    );
  const enroll = (enrollmentId: string, academicYearId: string, enrollmentDate: string) =>
    billing.handleEnrollment(
      {
        tenantId: TENANT,
        schoolId: SCHOOL,
        studentId: STUDENT,
        gradeLevel: '5',
        academicYearId,
        enrollmentId,
        enrollmentType: 'new_admission',
        entrySource: 'admission',
        enrollmentDate,
      } as any,
      ctx,
    );
  const books = () => assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: STUDENT });

  it('a re-enrollment in the same year bills only the fee the first enrollment did not', async () => {
    await createFee('Admission', 5000, { id: YEAR_1, label: '2083' });
    const first = await enroll('enr-1', YEAR_1, '2026-05-01');
    expect(first.feeCount).toBe(1);
    await books();

    await createFee('Uniform', 1200, { id: YEAR_1, label: '2083' });
    const second = await enroll('enr-2', YEAR_1, '2026-08-01');
    expect(second.invoiceId).toBeDefined();
    expect(second.feeCount).toBe(1);
    await books();

    const third = await enroll('enr-3', YEAR_1, '2026-09-01');
    expect(third).toMatchObject({ feeCount: 0 });
    expect(third.invoiceId).toBeUndefined();
    await books();
  });

  it('a fee without a year is billed again on the next year\'s enrollment', async () => {
    // A fee left without a year (older catalogs): create it, then drop its year.
    const registration = await createFee('Registration', 700, { id: YEAR_1, label: '2083' });
    const rows = await doc.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'tenantId = :t',
      FilterExpression: 'feeStructureId = :id AND entityType = :type',
      ExpressionAttributeValues: { ':t': TENANT, ':id': registration.id, ':type': 'FEE_STRUCTURE' },
    }));
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { tenantId: TENANT, entityKey: rows.Items![0].entityKey },
      UpdateExpression: 'REMOVE academicYear, academicYearId',
    }));
    const thisYear = await enroll('enr-4', YEAR_1, '2026-10-01');
    expect(thisYear.feeCount).toBe(1);

    const nextYear = await enroll('enr-5', YEAR_2, '2027-04-20');
    expect(nextYear.invoiceId).toBeDefined();
    expect(nextYear.feeCount).toBe(1);
    await books();
  });
});
