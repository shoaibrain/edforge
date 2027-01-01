/**
 * FIN-2.5 and FIN-2.9 against DynamoDB Local (review L6 on #737/#738): the
 * period guard sees a variant label, and a fee deleted and re-created with a
 * corrected amount is the same fee, through the real fee-structure and
 * invoice services and the real GSI reads.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { EntityKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { assertBooks } from './finance-books';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
// The finance switches come from an SSM parameter: give the suite a readable, empty set.
process.env.CORE_FLAGS_JSON ??= '{}';

const TABLE = `edforge-finance-guards-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111111a5';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222222b5';
const STUDENT = 'cccccccc-3333-4333-8333-3333333333c5';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555555e5';
const ctx = { tenantId: TENANT, userId: 'operator-1', email: 'op@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;

describe('billing guards on DynamoDB Local (FIN-2.5, FIN-2.9)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let fees: FeeStructuresService;
  let invoices: InvoicesService;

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
      getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
      getStudentInfo: jest.fn(async (id: string) => ({ studentId: id, schoolId: SCHOOL, firstName: 'A', lastName: 'B', gradeLevel: '5' })),
      getSchoolName: jest.fn().mockResolvedValue('Guard School'),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: '2083', startDate: '2026-04-14', endDate: '2027-04-13' }]),
    });
    const events = financeEventsStub();
    fees = new FeeStructuresService(ddb, events, identity);
    const accounts = new StudentAccountsService(ddb, identity);
    invoices = new InvoicesService(
      ddb,
      events,
      identity,
      { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null) } as any,
      new SequenceService(),
      fees,
      accounts,
      { optimize: jest.fn(async (u: any) => u) } as any,
    );
  });

  afterAll(async () => {
    try { await raw?.send(new DeleteTableCommand({ TableName: TABLE })); } catch { /* best effort */ }
    raw?.destroy();
    jest.restoreAllMocks();
  });

  const createFee = (name: string, amount: number) =>
    fees.create(
      SCHOOL,
      { name, feeType: 'lab', amount, currency: 'NPR', frequency: 'monthly', gradeLevels: [], academicYear: '2083', academicYearId: YEAR_ID } as any,
      ctx,
    );
  const bill = (feeStructureId: string, billingPeriod: string) =>
    invoices.generate(
      SCHOOL,
      { studentId: STUDENT, feeStructureIds: [feeStructureId], academicYear: '2083', billingPeriod, dueDate: '2026-12-01', autoIssue: true } as any,
      ctx,
    );
  const books = () => assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: STUDENT });

  it('FIN-2.5: a period billed as "Shrawan 2083" is refused as "shrawan  २०८३ "', async () => {
    const lab = await createFee('Science Lab', 400);
    await bill(lab.id, 'Shrawan 2083');
    await expect(bill(lab.id, 'shrawan  २०८३ ')).rejects.toMatchObject({ response: { code: 'DUPLICATE_PERIOD' } });
    await books();
  });

  it('FIN-2.9: a fee deleted and re-created at a corrected amount is the same fee for the period guard', async () => {
    const old = await createFee('Computer Lab', 500);
    await bill(old.id, 'Bhadra 2083');
    await expect(fees.delete(SCHOOL, old.id, ctx)).rejects.toMatchObject({ response: { code: 'FEE_STRUCTURE_BILLED' } });
    // A billed fee can no longer be deleted; rows deleted before that rule carry deletedAt.
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.feeStructure(SCHOOL, old.id) },
      UpdateExpression: 'SET isActive = :off, deletedAt = :now',
      ConditionExpression: 'attribute_exists(entityKey)',
      ExpressionAttributeValues: { ':off': false, ':now': '2026-12-01T00:00:00.000Z' },
    }));
    const replacement = await createFee('Computer Lab', 600);

    await expect(bill(replacement.id, 'Bhadra 2083')).rejects.toMatchObject({ response: { code: 'DUPLICATE_PERIOD' } });
    await expect(bill(replacement.id, 'Ashwin 2083')).resolves.toBeDefined();
    await books();
  });

  it('FIN-2.9: a fee retired and re-created at a corrected amount is the same fee for the period guard', async () => {
    const old = await createFee('Library', 500);
    await bill(old.id, 'Poush 2083');
    await expect(fees.delete(SCHOOL, old.id, ctx)).rejects.toMatchObject({ response: { code: 'FEE_STRUCTURE_BILLED' } });
    await fees.update(SCHOOL, old.id, { isActive: false } as any, ctx);
    const replacement = await createFee('Library', 600);

    await expect(bill(replacement.id, 'Poush 2083')).rejects.toMatchObject({ response: { code: 'DUPLICATE_PERIOD' } });
    await expect(bill(replacement.id, 'Falgun 2083')).resolves.toBeDefined();
    await books();
  });

  it('review #4: six concurrent creates for one period bill once; a cancel releases the period for a corrected re-bill', async () => {
    const lab = await createFee('Music', 300);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => bill(lab.id, 'Kartik 2083')));
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect((r.reason as any).response?.code).toBe('DUPLICATE_PERIOD');
    }
    await books();

    const invoiceId = (won[0] as PromiseFulfilledResult<any>).value.id;
    await invoices.update(SCHOOL, invoiceId, { status: 'cancelled', reason: 'Raised in error' } as any, ctx);
    await expect(bill(lab.id, 'Kartik 2083')).resolves.toBeDefined();
    await books();
  });

  it('a charge with no fee: six concurrent creates bill it once; a cancel releases it for a re-bill', async () => {
    const charge = () =>
      invoices.generate(
        SCHOOL,
        {
          studentId: STUDENT, feeStructureIds: [], academicYear: '2083', billingPeriod: 'Kartik 2083', dueDate: '2026-12-01', autoIssue: true,
          customLineItems: [{ name: 'School picnic', amount: 500, feeType: 'miscellaneous' }],
        } as any,
        ctx,
      );
    const results = await Promise.allSettled(Array.from({ length: 6 }, charge));
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect((r.reason as any).response?.code).toBe('DUPLICATE_PERIOD');
    }
    await books();

    const invoiceId = (won[0] as PromiseFulfilledResult<any>).value.id;
    await invoices.update(SCHOOL, invoiceId, { status: 'cancelled', reason: 'Raised in error' } as any, ctx);
    await expect(charge()).resolves.toBeDefined();
    await books();
  });

  it('verification N5: concurrent creates billing two ids of one fee family claim one period row', async () => {
    const lab = await createFee('Art Lab', 250);
    // A copy stored before create refused identical fees: another id, the same fee.
    const rows = await doc.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'tenantId = :t',
      FilterExpression: 'feeStructureId = :id',
      ExpressionAttributeValues: { ':t': TENANT, ':id': lab.id },
    }));
    const original = rows.Items!.find((r) => r.entityType === 'FEE_STRUCTURE')!;
    const copyId = 'ffffffff-6666-4666-8666-6666666666f5';
    const copy = JSON.parse(JSON.stringify(original).split(lab.id).join(copyId));
    await doc.send(new PutCommand({ TableName: TABLE, Item: copy }));

    const results = await Promise.allSettled([bill(lab.id, 'Mangsir 2083'), bill(copyId, 'Mangsir 2083')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason.response?.code).toBe('DUPLICATE_PERIOD');
    await books();
  });

  it('verification N4: a create records its commit on the idempotency claim; a claim taken over writes nothing', async () => {
    const lab = await createFee('Drama', 150);
    const claimKey = `IDEMPOTENCY#operator-1#11111111-1111-4111-8111-111111111111`;
    const claimedAt = '2026-11-13T00:00:00.000Z';
    await doc.send(new PutCommand({
      TableName: TABLE,
      Item: { tenantId: TENANT, entityKey: claimKey, entityType: 'IDEMPOTENCY_KEY', status: 'pending', claimedAt, responseStatus: 0, responseBody: '' },
    }));
    const billWithClaim = (period: string, claim: { entityKey: string; claimedAt: string }) =>
      invoices.generate(
        SCHOOL,
        { studentId: STUDENT, feeStructureIds: [lab.id], academicYear: '2083', billingPeriod: period, dueDate: '2026-12-01', autoIssue: true } as any,
        { ...ctx, idempotencyClaim: claim },
      );

    const invoice = await billWithClaim('Poush 2083', { entityKey: claimKey, claimedAt });
    const row = await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: claimKey } }));
    expect(row.Item).toMatchObject({ committedResourceId: invoice.id });

    // Another request took the claim over (its own claim time): the old one writes nothing.
    await expect(billWithClaim('Magh 2083', { entityKey: claimKey, claimedAt: '2026-11-12T00:00:00.000Z' }))
      .rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_REQUEST_IN_FLIGHT' } });
    const magh = await doc.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      FilterExpression: 'billingPeriod = :period',
      ExpressionAttributeValues: { ':t': TENANT, ':p': 'INVOICE#', ':period': 'Magh 2083' },
    }));
    expect(magh.Items).toEqual([]);
    await books();
  });
});
