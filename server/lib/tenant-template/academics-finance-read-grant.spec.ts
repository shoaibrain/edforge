import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { TenantTemplateStack } from './tenant-template-stack';
import type { ContainerInfo } from '../interfaces/container-info';

/**
 * R4B-9 — the academics school calendar reads the school's fee structures from
 * the finance table for its fee due-date layer. The cross-service grant the
 * deploy diff must show (CLAUDE.md "Cross-service DDB access needs an IAM
 * grant"): read-only, main table only, tenant-bound by dynamodb:LeadingKeys.
 */
describe('TenantTemplateStack.applyAcademicsFinanceReadGrant (R4B-9)', () => {
  const ACCOUNT = '123456789012';
  const REGION = 'ap-south-1';
  const FINANCE_TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-finance-basic`;

  function build(name: string) {
    const scope = new Stack(new App(), 'AcademicsFinanceReadHarness', { env: { account: ACCOUNT, region: REGION } });
    const role = new iam.Role(scope, 'AbacRoleUnderTest', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    const info: ContainerInfo = { name, environment: { TABLE_NAME: `edforge-${name}-basic` } };
    TenantTemplateStack.applyAcademicsFinanceReadGrant(scope, info, role, 'BASIC');
    return { scope, info };
  }

  it('academics: GetItem and Query on the finance table only, limited to the session tenant by LeadingKeys', () => {
    const { scope } = build('academics');
    Template.fromStack(scope).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: [
          {
            Effect: 'Allow',
            Action: ['dynamodb:GetItem', 'dynamodb:Query'],
            Resource: FINANCE_TABLE_ARN,
            Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] } },
          },
        ],
      }),
    });
  });

  it('academics: the function learns the table name from FINANCE_TABLE_NAME', () => {
    expect(build('academics').info.environment.FINANCE_TABLE_NAME).toBe('edforge-finance-basic');
  });

  it.each(['identity', 'finance'])('%s: nothing is granted or set', (name) => {
    const { scope, info } = build(name);
    Template.fromStack(scope).resourceCountIs('AWS::IAM::Policy', 0);
    expect(info.environment.FINANCE_TABLE_NAME).toBeUndefined();
  });
});
