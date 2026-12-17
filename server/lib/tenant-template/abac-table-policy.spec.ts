import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { EcsDynamoDB, TENANT_PREFIXED_INDEXES } from './ecs-dynamodb';

/**
 * The ABAC role of every table-backed service carries the EcsDynamoDB policy
 * document inline (`createAbacRole` in tenant-template-stack.ts). DynamoDB
 * authorizes each item of a TransactWriteItems on its own, so a ConditionCheck
 * item needs dynamodb:ConditionCheckItem, and it must sit under the same
 * dynamodb:LeadingKeys condition as the writes. DynamoDB Local does not
 * evaluate IAM, so no integration spec can catch a missing action.
 */
const TENANT_BOUND = { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] } };

type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: unknown };

function abacStatements(name: string): Statement[] {
  const stack = new Stack(new App(), `${name}AbacHarness`, { env: { account: '123456789012', region: 'ap-south-1' } });
  const storage = new EcsDynamoDB(stack, `${name}Storage`, {
    name,
    partitionKey: 'tenantId',
    sortKey: 'entityKey',
    tableName: `edforge-${name}-basic`,
    tenantName: 'basic',
  });
  new iam.Role(stack, `${name}-ABACRole`, {
    assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    inlinePolicies: { DynamoDBTenantAccess: storage.policyDocument },
  });
  const roles = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Role'));
  expect(roles).toHaveLength(1);
  const policies = (roles[0] as { Properties: { Policies: { PolicyName: string; PolicyDocument: { Statement: Statement[] } }[] } }).Properties.Policies;
  return policies.find((p) => p.PolicyName === 'DynamoDBTenantAccess')!.PolicyDocument.Statement;
}

describe('ABAC table policy', () => {
  it.each(['identity', 'academics', 'finance'])('%s: ConditionCheckItem is granted on the main table under LeadingKeys only', (name) => {
    const statements = abacStatements(name);
    const granting = statements.filter((s) => ([] as string[]).concat(s.Action).includes('dynamodb:ConditionCheckItem'));
    expect(granting).toHaveLength(1);
    const [s] = granting;
    expect(s.Effect).toBe('Allow');
    expect(s.Action).toEqual(expect.arrayContaining(['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem']));
    expect(s.Resource).toEqual({ 'Fn::GetAtt': [expect.stringMatching(new RegExp(`^${name}Storage`)), 'Arn'] });
    expect(s.Condition).toEqual(TENANT_BOUND);
  });

  const indexOf = (r: unknown) => /\/index\/(\w+)"/.exec(JSON.stringify(r))![1];

  it.each(['identity', 'academics', 'finance'])('%s: tenant-prefixed indexes are denied any key outside the tenant prefix', (name) => {
    const statements = abacStatements(name);
    const denies = statements.filter((s) => s.Effect === 'Deny');
    expect(denies).toHaveLength(1);
    const [deny] = denies;
    expect(deny.Action).toBe('dynamodb:Query');
    expect(([] as unknown[]).concat(deny.Resource).map(indexOf).sort()).toEqual([...TENANT_PREFIXED_INDEXES[name]].sort());
    expect(deny.Condition).toEqual({
      'ForAnyValue:StringNotLike': {
        'dynamodb:LeadingKeys': ['TENANT#${aws:PrincipalTag/tenant}', 'TENANT#${aws:PrincipalTag/tenant}#*', 'tenant#${aws:PrincipalTag/tenant}#*'],
      },
    });
  });

  it('a table with no audited index gets no deny', () => {
    expect(abacStatements('platform').filter((s) => s.Effect === 'Deny')).toHaveLength(0);
  });
});
