import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { PLATFORM_TABLE_NAME, PlatformTable, platformTenantReadStatement } from './platform-table';

function synth(): Template {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'PlatformTableTest', { env: { account: '111111111111', region: 'us-east-2' } });
  new PlatformTable(stack, 'Platform');
  return Template.fromStack(stack);
}

describe('PlatformTable', () => {
  const t = synth();

  it('is one on-demand table with a literal name, ttl and point-in-time recovery', () => {
    t.resourceCountIs('AWS::DynamoDB::Table', 1);
    t.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: PLATFORM_TABLE_NAME,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
    expect(PLATFORM_TABLE_NAME).toBe('edforge-platform-basic');
  });

  it('keeps its data on stack deletion', () => {
    const [table] = Object.values(t.findResources('AWS::DynamoDB::Table')) as Array<Record<string, unknown>>;
    expect(table.DeletionPolicy).toBe('Retain');
    expect(table.UpdateReplacePolicy).toBe('Retain');
  });

  it('has exactly one GSI, created with the table', () => {
    const [table] = Object.values(t.findResources('AWS::DynamoDB::Table')) as Array<{ Properties: { GlobalSecondaryIndexes: Array<Record<string, unknown>> } }>;
    expect(table.Properties.GlobalSecondaryIndexes).toHaveLength(1);
    t.hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: [{
        IndexName: 'GSI1',
        KeySchema: [
          { AttributeName: 'gsi1pk', KeyType: 'HASH' },
          { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      }],
    });
  });
});

describe('platformTenantReadStatement', () => {
  const statement = platformTenantReadStatement('arn:aws:dynamodb:us-east-2:111111111111:table/edforge-platform-basic').toStatementJson();

  it('allows GetItem and Query only, on the table ARN only', () => {
    expect(statement.Effect).toBe('Allow');
    expect([...statement.Action].sort()).toEqual(['dynamodb:GetItem', 'dynamodb:Query']);
    expect(statement.Resource).toBe('arn:aws:dynamodb:us-east-2:111111111111:table/edforge-platform-basic');
  });

  it('is limited to the principal tenant tag with the same condition as the service tables', () => {
    expect(statement.Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] },
    });
  });
});
