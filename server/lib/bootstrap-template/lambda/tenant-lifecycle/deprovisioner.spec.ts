/** Deprovisioner handler — C7.2, default-deny gate D7.4. */
const cognitoSend = jest.fn();
const ddbSend = jest.fn();
const snsSend = jest.fn();
const eventsSend = jest.fn();
const cfnSend = jest.fn();
const s3Send = jest.fn();

jest.mock('@aws-sdk/client-cognito-identity-provider', () => {
  const actual = jest.requireActual('@aws-sdk/client-cognito-identity-provider');
  return { ...actual, CognitoIdentityProviderClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => cognitoSend(...a) })) };
});
jest.mock('@aws-sdk/client-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/client-dynamodb');
  return { ...actual, DynamoDBClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => ddbSend(...a) })) };
});
jest.mock('@aws-sdk/client-sns', () => {
  const actual = jest.requireActual('@aws-sdk/client-sns');
  return { ...actual, SNSClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => snsSend(...a) })) };
});
jest.mock('@aws-sdk/client-eventbridge', () => {
  const actual = jest.requireActual('@aws-sdk/client-eventbridge');
  return { ...actual, EventBridgeClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => eventsSend(...a) })) };
});
jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return { ...actual, S3Client: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => s3Send(...a) })) };
});
jest.mock('@aws-sdk/client-cloudformation', () => {
  const actual = jest.requireActual('@aws-sdk/client-cloudformation');
  return { ...actual, CloudFormationClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => cfnSend(...a) })) };
});

const ENV = {
  EVENT_BUS_NAME: 'sbt-bus',
  EVENT_SOURCE: 'sbt.application.plane',
  SUCCESS_DETAIL_TYPE: 'sbt_aws_deprovisionSuccess',
  FAILURE_DETAIL_TYPE: 'sbt_aws_deprovisionFailure',
  TENANT_STACK_NAME: 'tenant-template-stack-basic',
  IDENTITY_TABLE_NAME: 'edforge-identity-basic',
  ACADEMICS_TABLE_NAME: 'edforge-academics-basic',
  FINANCE_TABLE_NAME: 'edforge-finance-basic',
  PROVISIONING_ALERT_TOPIC_ARN: 'arn:aws:sns:ap-south-1:111111111111:edforge-provisioning-alerts',
  TENANT_ALERT_TOPIC_PREFIX: 'edforge-alerts-tenant-',
  ANALYTICS_TABLE_NAME: 'edforge-analytics',
  USER_SESSION_EVENTS_TABLE_NAME: 'edforge-user-session-events',
  TENANT_OBJECT_BUCKETS: 'pdfs-bucket,pdf-assets-bucket',
  TENANT_REPORT_BUCKETS: 'reports-staging,reports-archive',
  PLATFORM_TABLE_NAME: 'edforge-platform-basic',
};
import { marshall } from '@aws-sdk/util-dynamodb';
const SERVICE_TABLES = ['edforge-identity-basic', 'edforge-academics-basic', 'edforge-finance-basic'];
const CONTEXT = { invokedFunctionArn: 'arn:aws:lambda:ap-south-1:111111111111:function:edforge-tenant-deprovisioner' };

type Cmd = { constructor: { name: string }; input: Record<string, any> };
const name = (c: unknown) => (c as Cmd).constructor.name;
const calls = (mock: jest.Mock, ctor: string) => mock.mock.calls.map((c) => c[0] as Cmd).filter((c) => name(c) === ctor);

function freshHandler() {
  jest.resetModules();
  Object.assign(process.env, ENV);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('./deprovisioner').handler as (e: unknown, c: unknown) => Promise<void>;
}

function offboarding(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt-2',
    source: 'sbt.control.plane',
    'detail-type': 'sbt_aws_offboardingRequest',
    detail: { tenantRegistrationId: 'reg-1', tenantId: 'tenant-1', tier: 'BASIC', ...overrides },
  };
}

/** #1981 — an offboarding record on the platform table. */
function offboardingRecord(state: string, deleteNotBefore?: string): Record<string, unknown> {
  return marshall({
    pk: 'tenant-1', sk: 'OFFBOARDING', state, tenantName: 'Test School', requestedAt: '2026-11-01T00:00:00.000Z', requestedBy: 'operator',
    retentionDays: 30, version: 2, updatedAt: '2026-11-01T00:00:00.000Z',
    ...(deleteNotBefore ? { deleteNotBefore, export: { exportId: 'x', bucket: 'b', archiveKey: 'k', manifestKey: 'm', sha256: 'abc', bytes: 10, rows: 5, documents: 1, createdAt: '2026-11-01T00:00:00.000Z' } } : {}),
  }, { removeUndefinedValues: true });
}

/** METADATA row (or none) + one page of tenant items per table, and the offboarding record (or none). */
function ddbWith(metadataTag: string | null | undefined, itemsPerTable = 3, offboardingItem?: Record<string, unknown>) {
  ddbSend.mockImplementation(async (cmd: Cmd) => {
    switch (name(cmd)) {
      case 'GetItemCommand':
        if (cmd.input.TableName === 'edforge-platform-basic') return offboardingItem ? { Item: offboardingItem } : {};
        if (metadataTag === undefined) return {};
        return { Item: metadataTag === null ? { tenantId: { S: 'tenant-1' } } : { tenantId: { S: 'tenant-1' }, tenantTag: { S: metadataTag } } };
      case 'QueryCommand':
        if (!SERVICE_TABLES.includes(cmd.input.TableName)) return { Items: [] };
        return { Items: Array.from({ length: itemsPerTable }, (_, i) => ({ tenantId: { S: 'tenant-1' }, entityKey: { S: `ROW#${i}` } })) };
      case 'BatchWriteItemCommand':
        return { UnprocessedItems: {} };
      default:
        return {};
    }
  });
}

const member = (Username: string, tenantId?: string) => ({
  Username,
  Attributes: tenantId ? [{ Name: 'custom:tenantId', Value: tenantId }] : [],
});

beforeEach(() => {
  cognitoSend.mockReset().mockImplementation(async (cmd: Cmd) =>
    name(cmd) === 'ListUsersInGroupCommand' ? { Users: [member('admin@example.com', 'tenant-1'), member('teacher@example.com', 'tenant-1')] } : {},
  );
  ddbSend.mockReset();
  snsSend.mockReset().mockResolvedValue({});
  eventsSend.mockReset().mockResolvedValue({ FailedEntryCount: 0, Entries: [{ EventId: 'e' }] });
  cfnSend.mockReset().mockResolvedValue({ Stacks: [{ Outputs: [{ OutputKey: 'TenantUserpoolId', OutputValue: 'ap-south-1_pool' }] }] });
  s3Send.mockReset().mockResolvedValue({});
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('tenant deprovisioner', () => {
  it('deprovisions an internal-dev tenant: users, group, three partitions, topic, then deprovisionSuccess', async () => {
    ddbWith('internal-dev');
    const handler = freshHandler();
    await handler(offboarding(), CONTEXT);

    expect(calls(cognitoSend, 'AdminDeleteUserCommand').map((c) => c.input.Username)).toEqual(['admin@example.com', 'teacher@example.com']);
    expect(calls(cognitoSend, 'DeleteGroupCommand')[0].input).toEqual({ UserPoolId: 'ap-south-1_pool', GroupName: 'tenant-1' });
    expect(calls(ddbSend, 'QueryCommand').map((c) => c.input.TableName)).toEqual(['edforge-academics-basic', 'edforge-finance-basic', ...SERVICE_TABLES, 'edforge-analytics']);
    const batches = calls(ddbSend, 'BatchWriteItemCommand');
    expect(batches).toHaveLength(3);
    expect(batches[0].input.RequestItems['edforge-identity-basic']).toHaveLength(3);
    expect(batches[0].input.RequestItems['edforge-identity-basic'][0]).toEqual({ DeleteRequest: { Key: { tenantId: { S: 'tenant-1' }, entityKey: { S: 'ROW#0' } } } });
    expect(calls(snsSend, 'DeleteTopicCommand')[0].input).toEqual({ TopicArn: 'arn:aws:sns:ap-south-1:111111111111:edforge-alerts-tenant-tenant-1' });

    const put = calls(eventsSend, 'PutEventsCommand');
    expect(put).toHaveLength(1);
    expect(put[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
    expect(JSON.parse(put[0].input.Entries[0].Detail)).toEqual({
      tenantRegistrationId: 'reg-1',
      tenantId: 'tenant-1',
      jobOutput: { tenantData: {}, tenantRegistrationData: { registrationStatus: 'Deleted' } },
    });
    expect(calls(snsSend, 'PublishCommand')).toHaveLength(0);
  });

  describe('#1858 B4: public QR verify rows', () => {
    const DOC_A = '0b6f3c1e-2d4a-4b5c-8d9e-0f1a2b3c4d5e';
    const DOC_B = '1c7a4d2f-3e5b-4c6d-9e0f-1a2b3c4d5e6f';
    function withIssued(entityKeys: string[], onDelete: (cmd: Cmd) => unknown = () => ({})) {
      ddbWith('internal-dev');
      const base = ddbSend.getMockImplementation()!;
      ddbSend.mockImplementation(async (cmd: Cmd) => {
        if (name(cmd) === 'QueryCommand' && cmd.input.KeyConditionExpression?.includes('begins_with')) {
          return { Items: cmd.input.TableName === 'edforge-academics-basic' ? entityKeys.map((k) => ({ entityKey: { S: k } })) : [] };
        }
        if (name(cmd) === 'DeleteItemCommand') return onDelete(cmd);
        return base(cmd);
      });
    }

    it('deletes each issued paper\'s row, only if it names this tenant, before the academics partition goes', async () => {
      withIssued([`ISSUED_DOCUMENT#stu-1#${DOC_A}`, `ISSUED_DOCUMENT#stu-2#${DOC_B}`]);
      await freshHandler()(offboarding(), CONTEXT);

      const issuedQuery = calls(ddbSend, 'QueryCommand')[0];
      expect(issuedQuery.input).toMatchObject({
        TableName: 'edforge-academics-basic',
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': { S: 'tenant-1' }, ':p': { S: 'ISSUED_DOCUMENT#' } },
      });
      const deletes = calls(ddbSend, 'DeleteItemCommand');
      expect(deletes.map((d) => d.input)).toEqual([DOC_A, DOC_B].map((id) => ({
        TableName: 'edforge-platform-basic',
        Key: { pk: { S: `DOC_VERIFY#${id}` }, sk: { S: 'DOC' } },
        ConditionExpression: 'tenantId = :t',
        ExpressionAttributeValues: { ':t': { S: 'tenant-1' } },
      })));
      const order = ddbSend.mock.calls.map((c) => name(c[0]));
      expect(order.lastIndexOf('DeleteItemCommand')).toBeLessThan(order.indexOf('BatchWriteItemCommand'));
      expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
    });

    it('finds the invoices and receipts finance marked', async () => {
      withIssued([]);
      const base = ddbSend.getMockImplementation()!;
      ddbSend.mockImplementation(async (cmd: Cmd) => (name(cmd) === 'QueryCommand' && cmd.input.TableName === 'edforge-finance-basic' && cmd.input.KeyConditionExpression?.includes('begins_with')
        ? { Items: [{ entityKey: { S: `ISSUED_DOCUMENT#invoice#${DOC_A}` } }] }
        : base(cmd)));
      await freshHandler()(offboarding(), CONTEXT);
      expect(calls(ddbSend, 'DeleteItemCommand').map((c) => c.input.Key.pk.S)).toEqual([`DOC_VERIFY#${DOC_A}`]);
    });

    it('skips serial counters and malformed keys, and leaves a row that is gone or names another tenant', async () => {
      const conditionFailed = Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      withIssued([`ISSUED_DOCUMENT#stu-1#${DOC_A}`, `ISSUED_DOCUMENT#stu-1#${DOC_B}`, 'ISSUED_DOCUMENT#stu-1#not-a-uuid'], (cmd) => {
        if (cmd.input.Key.pk.S === `DOC_VERIFY#${DOC_A}`) throw conditionFailed;
        return {};
      });
      await freshHandler()(offboarding(), CONTEXT);
      expect(calls(ddbSend, 'DeleteItemCommand').map((d) => d.input.Key.pk.S)).toEqual([`DOC_VERIFY#${DOC_A}`, `DOC_VERIFY#${DOC_B}`]);
      expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
    });

    it('any other delete error fails the run before the tenant\'s rows are deleted, so a retry can still find the ids', async () => {
      withIssued([`ISSUED_DOCUMENT#stu-1#${DOC_A}`], () => { throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }); });
      await expect(freshHandler()(offboarding(), CONTEXT)).rejects.toThrow('throttled');
      expect(calls(ddbSend, 'BatchWriteItemCommand')).toHaveLength(0);
      expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionFailure');
    });
  });

  it('never deletes a group member that belongs to another tenant (SEC-04): skips it, counts it, alerts, still succeeds', async () => {
    ddbWith('internal-dev');
    cognitoSend.mockImplementation(async (cmd: Cmd) =>
      name(cmd) === 'ListUsersInGroupCommand'
        ? { Users: [member('admin@example.com', 'tenant-1'), member('other-admin@example.com', 'tenant-2'), member('orphan@example.com')] }
        : {},
    );
    const handler = freshHandler();
    await handler(offboarding(), CONTEXT);

    expect(calls(cognitoSend, 'AdminDeleteUserCommand').map((c) => c.input.Username)).toEqual(['admin@example.com']);
    expect(calls(cognitoSend, 'DeleteGroupCommand')).toHaveLength(1);
    const metricLines = (console.log as jest.Mock).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"LifecycleForeignUserSkipped":1'));
    expect(metricLines).toHaveLength(2);
    const alert = calls(snsSend, 'PublishCommand');
    expect(alert).toHaveLength(1);
    expect(alert[0].input.Subject).toMatch(/kept 2 user\(s\) of another tenant/);
    expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
  });

  it('collects every page of members before deleting any', async () => {
    ddbWith('internal-dev');
    const order: string[] = [];
    cognitoSend.mockImplementation(async (cmd: Cmd) => {
      order.push(name(cmd));
      if (name(cmd) === 'ListUsersInGroupCommand') {
        return cmd.input.NextToken
          ? { Users: [member('b@example.com', 'tenant-1')] }
          : { Users: [member('a@example.com', 'tenant-1')], NextToken: 'p2' };
      }
      return {};
    });
    const handler = freshHandler();
    await handler(offboarding(), CONTEXT);
    expect(order.slice(0, 4)).toEqual(['ListUsersInGroupCommand', 'ListUsersInGroupCommand', 'AdminDeleteUserCommand', 'AdminDeleteUserCommand']);
  });

  it.each([
    ['production', 'production'],
    ['no tenantTag', null],
    ['no METADATA row', undefined],
  ])('refuses a %s tenant without confirmProduction: deprovisionFailure, alert, nothing deleted', async (_label, tag) => {
    ddbWith(tag as string | null | undefined);
    const handler = freshHandler();
    await expect(handler(offboarding(), CONTEXT)).resolves.toBeUndefined();
    expect(calls(cognitoSend, 'AdminDeleteUserCommand')).toHaveLength(0);
    expect(calls(ddbSend, 'BatchWriteItemCommand')).toHaveLength(0);
    expect(calls(snsSend, 'DeleteTopicCommand')).toHaveLength(0);
    const put = calls(eventsSend, 'PutEventsCommand');
    expect(put).toHaveLength(1);
    expect(put[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionFailure');
    expect(JSON.parse(put[0].input.Entries[0].Detail).jobOutput).toMatchObject({ tenantStatus: 'Failed to deprovision tenant.' });
    expect(calls(snsSend, 'PublishCommand')[0].input.Subject).toMatch(/refused/);
  });

  it('deprovisions a production tenant when the request carries confirmProduction: true', async () => {
    ddbWith('production', 30, offboardingRecord('exported', '2026-12-01T00:00:00.000Z'));
    const handler = freshHandler();
    await handler(offboarding({ confirmProduction: true }), CONTEXT);
    const batches = calls(ddbSend, 'BatchWriteItemCommand');
    expect(batches).toHaveLength(6);
    expect(batches[0].input.RequestItems['edforge-identity-basic']).toHaveLength(25);
    expect(batches[1].input.RequestItems['edforge-identity-basic']).toHaveLength(5);
    expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
  });

  it('retries unprocessed batch deletes and tolerates a group that is already gone', async () => {
    let first = true;
    ddbSend.mockImplementation(async (cmd: Cmd) => {
      switch (name(cmd)) {
        case 'GetItemCommand':
          return cmd.input.TableName === 'edforge-platform-basic' ? {} : { Item: { tenantTag: { S: 'internal-dev' } } };
        case 'QueryCommand':
          if (!SERVICE_TABLES.includes(cmd.input.TableName)) return { Items: [] };
          return { Items: [{ tenantId: { S: 'tenant-1' }, entityKey: { S: 'ROW#0' } }] };
        case 'BatchWriteItemCommand': {
          if (first) {
            first = false;
            return { UnprocessedItems: cmd.input.RequestItems };
          }
          return { UnprocessedItems: {} };
        }
        default:
          return {};
      }
    });
    cognitoSend.mockImplementation(async (cmd: Cmd) => {
      if (name(cmd) === 'ListUsersInGroupCommand') throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
      return {};
    });
    const handler = freshHandler();
    await handler(offboarding(), CONTEXT);
    expect(calls(ddbSend, 'BatchWriteItemCommand')).toHaveLength(4);
    expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
  });

  it('emits deprovisionFailure and rethrows on an unexpected error', async () => {
    ddbWith('internal-dev');
    cognitoSend.mockImplementation(async (cmd: Cmd) => {
      if (name(cmd) === 'ListUsersInGroupCommand') throw Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' });
      return {};
    });
    const handler = freshHandler();
    await expect(handler(offboarding(), CONTEXT)).rejects.toThrow('throttled');
    expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionFailure');
    expect(calls(snsSend, 'PublishCommand')[0].input.Subject).toMatch(/failed/);
  });

  it('CORE-13.B06: also deletes users with the tenant claim outside the group, collected before any delete', async () => {
    ddbWith('internal-dev');
    const order: string[] = [];
    cognitoSend.mockImplementation(async (cmd: Cmd) => {
      order.push(name(cmd));
      if (name(cmd) === 'ListUsersInGroupCommand') return { Users: [member('admin@example.com', 'tenant-1')] };
      if (name(cmd) === 'ListUsersCommand') {
        return cmd.input.PaginationToken
          ? { Users: [member('stray@example.com', 'tenant-1'), member('other@example.com', 'tenant-2')] }
          : { Users: [member('partial@example.com', 'tenant-1')], PaginationToken: 'p2' };
      }
      return {};
    });
    const handler = freshHandler();
    await handler(offboarding(), CONTEXT);
    expect(calls(cognitoSend, 'AdminDeleteUserCommand').map((c) => c.input.Username)).toEqual(['admin@example.com', 'partial@example.com', 'stray@example.com']);
    expect(calls(cognitoSend, 'ListUsersCommand')[0].input).toMatchObject({ UserPoolId: 'ap-south-1_pool', AttributesToGet: ['sub', 'custom:tenantId'] });
    const firstClaimDelete = order.indexOf('AdminDeleteUserCommand', order.indexOf('ListUsersCommand'));
    expect(order.lastIndexOf('ListUsersCommand')).toBeLessThan(firstClaimDelete);
  });

  it('CORE-13.B06: deletes the analytics aggregates and every deleted user\'s session events for this tenant', async () => {
    const withSub = (Username: string, sub: string) => ({ Username, Attributes: [{ Name: 'custom:tenantId', Value: 'tenant-1' }, { Name: 'sub', Value: sub }] });
    cognitoSend.mockImplementation(async (cmd: Cmd) => (name(cmd) === 'ListUsersInGroupCommand' ? { Users: [withSub('admin@example.com', 'sub-admin')] } : {}));
    ddbSend.mockImplementation(async (cmd: Cmd) => {
      switch (name(cmd)) {
        case 'GetItemCommand':
          return cmd.input.TableName === 'edforge-platform-basic' ? {} : { Item: { tenantTag: { S: 'internal-dev' } } };
        case 'QueryCommand':
          if (cmd.input.TableName === 'edforge-identity-basic') return { Items: [{ tenantId: { S: 'tenant-1' }, entityKey: { S: 'USER#sub-jit' }, entityType: { S: 'USER' }, userId: { S: 'sub-jit' } }] };
          if (cmd.input.TableName === 'edforge-analytics') return { Items: [{ PK: { S: 'TENANT#tenant-1' }, SK: { S: 'DAY#2026-11-01#logins' } }] };
          if (cmd.input.TableName === 'edforge-user-session-events') return { Items: [{ PK: cmd.input.ExpressionAttributeValues[':pk'], SK: { S: 'EVENT#1' } }] };
          return { Items: [] };
        case 'BatchWriteItemCommand':
          return { UnprocessedItems: {} };
        default:
          return {};
      }
    });
    const handler = freshHandler();
    await handler(offboarding(), CONTEXT);
    const sessionQueries = calls(ddbSend, 'QueryCommand').filter((c) => c.input.TableName === 'edforge-user-session-events');
    expect(sessionQueries.map((c) => c.input.ExpressionAttributeValues[':pk'].S).sort()).toEqual(['USER#sub-admin', 'USER#sub-jit']);
    expect(sessionQueries[0].input).toMatchObject({ FilterExpression: 'tenantId = :t', ExpressionAttributeValues: expect.objectContaining({ ':t': { S: 'tenant-1' } }) });
    const deletedTables = calls(ddbSend, 'BatchWriteItemCommand').flatMap((c) => Object.keys(c.input.RequestItems));
    expect(deletedTables).toEqual(expect.arrayContaining(['edforge-analytics', 'edforge-user-session-events']));
    expect(calls(ddbSend, 'BatchWriteItemCommand').find((c) => c.input.RequestItems['edforge-analytics'])!.input.RequestItems['edforge-analytics'][0])
      .toEqual({ DeleteRequest: { Key: { PK: { S: 'TENANT#tenant-1' }, SK: { S: 'DAY#2026-11-01#logins' } } } });
  });

  it('CORE-13.B06: deletes every object version under tenants/<tid>/ in both buckets; a missing bucket or analytics table is nothing to delete', async () => {
    ddbWith('internal-dev');
    s3Send.mockImplementation(async (cmd: Cmd) => {
      if (name(cmd) === 'ListObjectVersionsCommand') {
        if (cmd.input.Bucket === 'pdfs-bucket') throw Object.assign(new Error('gone'), { name: 'NoSuchBucket' });
        return cmd.input.KeyMarker
          ? { Versions: [{ Key: 'tenants/tenant-1/b.png', VersionId: 'v3' }], IsTruncated: false }
          : { Versions: [{ Key: 'tenants/tenant-1/a.png', VersionId: 'v1' }], DeleteMarkers: [{ Key: 'tenants/tenant-1/a.png', VersionId: 'v2' }], IsTruncated: true, NextKeyMarker: 'k', NextVersionIdMarker: 'v' };
      }
      return {};
    });
    const handler = freshHandler();
    await handler(offboarding(), CONTEXT);
    const lists = calls(s3Send, 'ListObjectVersionsCommand').filter((c) => c.input.Bucket.endsWith('-bucket'));
    expect(lists.every((c) => c.input.Prefix === 'tenants/tenant-1/')).toBe(true);
    expect(calls(s3Send, 'DeleteObjectsCommand').map((c) => c.input.Delete.Objects)).toEqual([
      [{ Key: 'tenants/tenant-1/a.png', VersionId: 'v1' }, { Key: 'tenants/tenant-1/a.png', VersionId: 'v2' }],
      [{ Key: 'tenants/tenant-1/b.png', VersionId: 'v3' }],
    ]);
    expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
  });

  it('C1: also deletes every report CSV version under tenant=<tid>/ in the reporting staging and archive buckets', async () => {
    ddbWith('internal-dev');
    s3Send.mockImplementation(async (cmd: Cmd) => {
      if (name(cmd) === 'ListObjectVersionsCommand' && cmd.input.Bucket.startsWith('reports-')) {
        return {
          Versions: [
            { Key: `tenant=tenant-1/school=s-1/template=flash1/year=2082/snap.csv`, VersionId: `${cmd.input.Bucket}-v1` },
            { Key: 'tenant=tenant-10/school=s-9/x.csv', VersionId: 'other' },
          ],
          IsTruncated: false,
        };
      }
      return {};
    });
    await freshHandler()(offboarding(), CONTEXT);
    const reportLists = calls(s3Send, 'ListObjectVersionsCommand').filter((c) => c.input.Bucket.startsWith('reports-'));
    expect(reportLists.map((c) => [c.input.Bucket, c.input.Prefix])).toEqual([['reports-staging', 'tenant=tenant-1/'], ['reports-archive', 'tenant=tenant-1/']]);
    const reportDeletes = calls(s3Send, 'DeleteObjectsCommand').filter((c) => c.input.Bucket.startsWith('reports-'));
    expect(reportDeletes.map((c) => [c.input.Bucket, c.input.Delete.Objects.map((o: { VersionId: string }) => o.VersionId)])).toEqual([
      ['reports-staging', ['reports-staging-v1']],
      ['reports-archive', ['reports-archive-v1']],
    ]);
    expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
  });

  it('C1: an unconfirmed production tenant is still refused and no report CSV is touched', async () => {
    ddbWith('production', 3, offboardingRecord('exported', '2026-12-01T00:00:00.000Z'));
    await freshHandler()(offboarding(), CONTEXT);
    expect(calls(s3Send, 'ListObjectVersionsCommand')).toHaveLength(0);
    expect(calls(s3Send, 'DeleteObjectsCommand')).toHaveLength(0);
    expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionFailure');
  });

  describe('#1981 offboarding gate', () => {
    const refusedWith = (re: RegExp) => {
      expect(calls(ddbSend, 'BatchWriteItemCommand')).toHaveLength(0);
      expect(calls(cognitoSend, 'AdminDeleteUserCommand')).toHaveLength(0);
      expect(calls(s3Send, 'DeleteObjectsCommand')).toHaveLength(0);
      const put = calls(eventsSend, 'PutEventsCommand');
      expect(put[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionFailure');
      expect(JSON.stringify(calls(snsSend, 'PublishCommand')[0].input)).toMatch(re);
    };

    it('refuses a confirmed production tenant with no offboarding record and deletes nothing', async () => {
      ddbWith('production', 3);
      await freshHandler()(offboarding({ confirmProduction: true }), CONTEXT);
      refusedWith(/no offboarding in progress/);
    });

    it('refuses while the export has not finished', async () => {
      ddbWith('production', 3, offboardingRecord('requested'));
      await freshHandler()(offboarding({ confirmProduction: true }), CONTEXT);
      refusedWith(/export has not finished/);
    });

    it('refuses inside the retention window, even for an internal tenant', async () => {
      ddbWith('internal-dev', 3, offboardingRecord('exported', '2999-01-01T00:00:00.000Z'));
      await freshHandler()(offboarding(), CONTEXT);
      refusedWith(/retention window runs until 2999-01-01/);
    });

    it('a cancelled offboarding on an internal tenant deletes as before', async () => {
      ddbWith('internal-dev', 3, offboardingRecord('cancelled'));
      await freshHandler()(offboarding(), CONTEXT);
      expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
      expect(calls(ddbSend, 'UpdateItemCommand')).toHaveLength(1);
    });

    it('a tenant with no METADATA row is not held by the gate (orphan cleanup, confirmProduction)', async () => {
      ddbWith(undefined, 1);
      await freshHandler()(offboarding({ confirmProduction: true }), CONTEXT);
      expect(calls(ddbSend, 'GetItemCommand').map((c) => c.input.TableName)).not.toContain('edforge-platform-basic');
      expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
    });

    it('after the window: deletes, records the receipt on the record and sends it to the operator', async () => {
      ddbWith('production', 3, offboardingRecord('exported', '2026-12-01T00:00:00.000Z'));
      await freshHandler()(offboarding({ confirmProduction: true }), CONTEXT);
      const update = calls(ddbSend, 'UpdateItemCommand');
      expect(update).toHaveLength(1);
      expect(update[0].input.TableName).toBe('edforge-platform-basic');
      expect(update[0].input.Key).toEqual({ pk: { S: 'tenant-1' }, sk: { S: 'OFFBOARDING' } });
      expect(update[0].input.ExpressionAttributeValues[':deleted']).toEqual({ S: 'deleted' });
      expect(update[0].input.ExpressionAttributeValues[':d'].M.usersDeleted).toEqual({ N: '2' });
      const receipt = calls(snsSend, 'PublishCommand').find((c) => /Deletion receipt/.test(c.input.Subject));
      expect(receipt?.input.Subject).toContain('Test School');
      expect(JSON.parse(receipt!.input.Message).receipt).toMatch(/Sign-in accounts removed: 2/);
      expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
    });

    it('a failed receipt write does not fail the deletion', async () => {
      ddbWith('production', 3, offboardingRecord('exported', '2026-12-01T00:00:00.000Z'));
      const base = ddbSend.getMockImplementation()!;
      ddbSend.mockImplementation(async (cmd: Cmd) => {
        if (name(cmd) === 'UpdateItemCommand') throw new Error('throttled');
        return base(cmd);
      });
      await freshHandler()(offboarding({ confirmProduction: true }), CONTEXT);
      expect(calls(eventsSend, 'PutEventsCommand')[0].input.Entries[0].DetailType).toBe('sbt_aws_deprovisionSuccess');
    });
  });
});
