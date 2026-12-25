/**
 * "Paid through" on a one-account read, over a local DynamoDB: the student's
 * own bills at this school, from the index every one-student read uses.
 *
 *   npm run test:integration -- finance-paid-through
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';
import { financeFlagOn } from '../../microservices/finance/src/common/flags/finance-flags';
import { financeIdentityStub } from './finance-stubs';

jest.mock('../../microservices/finance/src/common/flags/finance-flags', () => ({ financeFlagOn: jest.fn() }));

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-paid-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111114';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-22222222222a';
const OTHER_SCHOOL = 'bbbbbbbb-2222-4222-8222-22222222222b';
const STUDENT = 'cccccccc-3333-4333-8333-00000000000a';

const ctx = { tenantId: TENANT, userId: 'operator-1', email: 'ops@example.com', role: 'TenantAdmin', jwtToken: 'jwt' } as any;

describe('paid through (real local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let accounts: StudentAccountsService;

  beforeAll(async () => {
    rawClient = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    const keys = ['tenantId', 'entityKey', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk'];
    const schema = (hash: string, range: string) => [
      { AttributeName: hash, KeyType: 'HASH' as const },
      { AttributeName: range, KeyType: 'RANGE' as const },
    ];
    await rawClient.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: schema('tenantId', 'entityKey'),
        AttributeDefinitions: keys.map((AttributeName) => ({ AttributeName, AttributeType: 'S' as const })),
        GlobalSecondaryIndexes: [1, 2].map((n) => ({
          IndexName: `GSI${n}`,
          KeySchema: schema(`gsi${n}pk`, `gsi${n}sk`),
          Projection: { ProjectionType: 'ALL' as const },
        })),
      }),
    );
    const docClient = DynamoDBDocumentClient.from(rawClient);
    process.env.TABLE_NAME = TABLE;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(docClient);
    accounts = new StudentAccountsService(ddb, financeIdentityStub({}));

    const put = (Item: Record<string, unknown>) => docClient.send(new PutCommand({ TableName: TABLE, Item: { tenantId: TENANT, ...Item } }));
    await put({
      entityKey: EntityKeyBuilder.billingAccount(SCHOOL, STUDENT),
      accountId: 'acct-1', schoolId: SCHOOL, studentId: STUDENT, studentName: 'Test Student', balance: 100, totalPaid: 200,
    });
    const bill = (n: number, month: string, amountDue: number, schoolId = SCHOOL) =>
      put({
        entityKey: `INVOICE#${n}`,
        gsi2pk: GSIKeyBuilder.studentScope(TENANT, STUDENT),
        gsi2sk: `INVOICE#${n}`,
        schoolId, studentId: STUDENT, amountDue,
        status: amountDue > 0 ? 'issued' : 'paid',
        dueDate: `2027-${month}-10`,
        billingPeriodRange: `2027-${month}-01..2027-${month}-28`,
      });
    await bill(1, '01', 0);
    await bill(2, '02', 0);
    await bill(3, '03', 100);
    await bill(4, '01', 50, OTHER_SCHOOL);
  });

  afterAll(async () => {
    await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    rawClient?.destroy();
  });

  const read = async () => (await accounts.list(SCHOOL, ctx, { studentId: STUDENT })).items[0];

  it('states the last paid month before the one still owing, from this school only', async () => {
    jest.mocked(financeFlagOn).mockResolvedValue(true);
    expect((await read()).paidThrough).toBe('2027-02-28');
  });

  it('is not sent while the school has the switch off', async () => {
    jest.mocked(financeFlagOn).mockResolvedValue(false);
    const account = await read();
    expect(account.id).toBe('acct-1');
    expect(account).not.toHaveProperty('paidThrough');
  });

  it('leaves the account readable when the switch cannot be read', async () => {
    jest.mocked(financeFlagOn).mockRejectedValue(new Error('unavailable'));
    expect((await read()).id).toBe('acct-1');
  });
});
