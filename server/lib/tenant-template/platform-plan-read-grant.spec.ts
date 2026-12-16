import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { TenantTemplateStack } from './tenant-template-stack';
import type { ContainerInfo } from '../interfaces/container-info';

/**
 * #1958 — every service reads its tenant's plan row from the platform table.
 * The grant the deploy diff must show (CLAUDE.md "Cross-service DDB access
 * needs an IAM grant"): read-only, main table only (no index), tenant-bound
 * by dynamodb:LeadingKeys. Platform rows and the sweep index stay unreachable.
 */
describe('TenantTemplateStack.applyPlatformPlanReadGrant (#1958)', () => {
  const ACCOUNT = '123456789012';
  const REGION = 'ap-south-1';
  const PLATFORM_TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-platform-basic`;

  function build(name: string) {
    const scope = new Stack(new App(), 'PlatformPlanReadHarness', { env: { account: ACCOUNT, region: REGION } });
    const role = new iam.Role(scope, 'AbacRoleUnderTest', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    const info: ContainerInfo = { name, environment: { TABLE_NAME: `edforge-${name}-basic` } };
    TenantTemplateStack.applyPlatformPlanReadGrant(scope, info, role);
    return { scope, info };
  }

  it.each(['identity', 'academics', 'finance'])(
    '%s: GetItem and Query on the platform table only, limited to the session tenant by LeadingKeys',
    (name) => {
      const { scope } = build(name);
      Template.fromStack(scope).hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: Match.objectLike({
          Statement: [
            {
              Effect: 'Allow',
              Action: ['dynamodb:GetItem', 'dynamodb:Query'],
              Resource: PLATFORM_TABLE_ARN,
              Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] } },
            },
          ],
        }),
      });
    },
  );

  it('grants no write action and no index access', () => {
    const { scope } = build('finance');
    const policies = Object.values(Template.fromStack(scope).findResources('AWS::IAM::Policy')) as Array<{
      Properties: { PolicyDocument: { Statement: Array<{ Action: string[]; Resource: string }> } };
    }>;
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(statements).toHaveLength(1);
    expect(statements[0].Action.some((a) => /Put|Update|Delete|Batch|Transact/.test(a))).toBe(false);
    expect(String(statements[0].Resource)).not.toContain('/index/');
  });

  it('the function learns the table name from PLATFORM_TABLE_NAME', () => {
    expect(build('academics').info.environment.PLATFORM_TABLE_NAME).toBe('edforge-platform-basic');
  });
});
