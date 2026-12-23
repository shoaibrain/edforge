import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { TenantTemplateStack } from './tenant-template-stack';
import type { ContainerInfo } from '../interfaces/container-info';

/**
 * #2388 — the paper expiry warning reads staff roles from the identity table
 * through a tenant-tagged session: Query only, main table only, and bound to
 * the session's tenant by dynamodb:LeadingKeys.
 */
describe('TenantTemplateStack.applyAcademicsIdentityStaffReadGrant (#2388)', () => {
  const ACCOUNT = '123456789012';
  const REGION = 'ap-south-1';
  const IDENTITY_TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-identity-basic`;

  function build(name: string) {
    const scope = new Stack(new App(), 'AcademicsIdentityStaffReadHarness', { env: { account: ACCOUNT, region: REGION } });
    const role = new iam.Role(scope, 'AbacRoleUnderTest', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    const info: ContainerInfo = { name, environment: { TABLE_NAME: `edforge-${name}-basic` } };
    TenantTemplateStack.applyAcademicsIdentityStaffReadGrant(scope, info, role, 'BASIC');
    return { scope };
  }

  it('academics: Query on the identity main table only, limited to the session tenant by LeadingKeys', () => {
    const { scope } = build('academics');
    const t = Template.fromStack(scope);
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: [
          {
            Effect: 'Allow',
            Action: 'dynamodb:Query',
            Resource: IDENTITY_TABLE_ARN,
            Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] } },
          },
        ],
      }),
    });
    expect(JSON.stringify(t.findResources('AWS::IAM::Policy'))).not.toContain('/index');
  });

  it.each(['identity', 'finance'])('%s gets no identity staff read', (name) => {
    const { scope } = build(name);
    expect(Template.fromStack(scope).findResources('AWS::IAM::Policy')).toEqual({});
  });
});
