import * as fs from 'fs';
import * as path from 'path';
import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { TenantTemplateStack } from './tenant-template-stack';

// The identity jobs function creates guardian logins, which reads academics student records by GSI.
describe('identity jobs function: academics student read', () => {
  const ACADEMICS_ARN = 'arn:aws:dynamodb:ap-south-1:123456789012:table/edforge-academics-basic';

  it('the jobs role is built with the academics table', () => {
    const source = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    const call = source.slice(source.indexOf('role: identityJobs.role'), source.indexOf('JobsAdditionalPolicy'));
    expect(call).toContain('academicsTableArn:');
    expect(call).toContain('table/edforge-academics-');
  });

  it('which gives it Query on the academics indexes', () => {
    const scope = new Stack(new App(), 'IdentityJobsAcademicsRead', { env: { account: '123456789012', region: 'ap-south-1' } });
    const principal = { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') };
    TenantTemplateStack.applyServicePrincipalGrants(scope, {
      info: { name: 'identity', environment: {} },
      role: new iam.Role(scope, 'Jobs', principal),
      abacRole: new iam.Role(scope, 'Abac', principal),
      tableArn: 'arn:aws:dynamodb:ap-south-1:123456789012:table/edforge-identity-basic',
      userPoolArn: 'arn:aws:cognito-idp:ap-south-1:123456789012:userpool/pool',
      identityTableArn: 'arn:aws:dynamodb:ap-south-1:123456789012:table/edforge-identity-basic',
      academicsTableArn: ACADEMICS_ARN,
      additionalPolicyId: 'unused',
    });
    Template.fromStack(scope).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([Match.objectLike({ Action: 'dynamodb:Query', Resource: Match.arrayWith([`${ACADEMICS_ARN}/index/GSI1`]) })]),
      }),
    });
  });
});
