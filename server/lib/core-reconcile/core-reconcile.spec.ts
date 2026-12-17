import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as fs from 'fs';
import * as path from 'path';
import { CoreReconcile, CORE_RECONCILE_SCHEDULE, CORE_RECONCILE_TIMEZONE } from './core-reconcile';

function synth() {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  const userPool = new cognito.UserPool(stack, 'Pool');
  new CoreReconcile(stack, 'R', { tier: 'BASIC', userPool });
  return { template: Template.fromStack(stack), poolId: stack.getLogicalId(userPool.node.defaultChild as cognito.CfnUserPool) };
}

describe('CoreReconcile (CORE-10.B05)', () => {
  it('a nightly schedule, 01:15 Asia/Kathmandu, invokes the function', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: CORE_RECONCILE_SCHEDULE,
      ScheduleExpressionTimezone: CORE_RECONCILE_TIMEZONE,
      State: 'ENABLED',
    });
    expect(CORE_RECONCILE_SCHEDULE).toBe('cron(15 1 * * ? *)');
  });

  it('the function reads both tenant tables and the pool, named for the tier', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-core-reconcile-basic',
      Environment: { Variables: Match.objectLike({ IDENTITY_TABLE: 'edforge-identity-basic', ACADEMICS_TABLE: 'edforge-academics-basic' }) },
    });
  });

  it('its role is read-only: query and get on the two tables, list on the pool, read metrics', () => {
    const { template, poolId } = synth();
    const policies = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p: any) => p.Properties.PolicyDocument.Statement.some((s: any) => s.Sid === 'ReadTenantTables'));
    expect(policies).toHaveLength(1);
    const statements = (policies[0] as any).Properties.PolicyDocument.Statement;
    const actions = statements.flatMap((s: any) => [].concat(s.Action));
    expect(actions.sort()).toEqual([
      'cloudwatch:GetMetricData', 'cognito-idp:ListGroups', 'cognito-idp:ListUsers', 'cognito-idp:ListUsers', 'cognito-idp:ListUsersInGroup', 'cognito-idp:ListUsersInGroup',
      'dynamodb:GetItem', 'dynamodb:Query', 'ssm:GetParametersByPath',
    ]);
    const own = statements.find((s: any) => s.Sid === 'ReadTenantOwnPools');
    expect(own.Condition).toEqual({ Null: { 'aws:ResourceTag/edforge:tenantId': 'false' } });
    expect(JSON.stringify(own.Resource)).toContain('userpool/*');
    expect(statements.find((s: any) => s.Sid === 'ReadTenantPool').Resource).toEqual({ 'Fn::GetAtt': [poolId, 'Arn'] });
    expect(JSON.stringify(statements.find((s: any) => s.Sid === 'ReadTenantTables').Resource)).toMatch(/table\/edforge-identity-basic.*table\/edforge-academics-basic/);
  });

  it('the tenant stack creates it once, on its own tenant pool', () => {
    const src = fs.readFileSync(path.join(__dirname, '../tenant-template/tenant-template-stack.ts'), 'utf8');
    expect(src.match(/new CoreReconcile\(this, "CoreReconcile", \{ tier: props\.tier, userPool: identityProvider\.tenantUserPool \}\)/g)).toHaveLength(1);
  });
});
