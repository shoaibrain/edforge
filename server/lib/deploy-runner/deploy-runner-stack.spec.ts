import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DeployRunnerStack } from './deploy-runner-stack';

const CONNECTION = 'example-connection-arn';

function synth(profile = 'prod'): Template {
  const app = new cdk.App();
  const stack = new DeployRunnerStack(app, 'edforge-deploy-runner', {
    profile,
    githubOwner: 'example',
    githubRepo: 'repo',
    connectionArn: CONNECTION,
  });
  return Template.fromStack(stack);
}

function policyStatements(template: Template): Array<Record<string, unknown>> {
  const roles = template.findResources('AWS::IAM::Role');
  return Object.values(roles).flatMap((r) =>
    ((r.Properties?.Policies ?? []) as Array<{ PolicyDocument: { Statement: Array<Record<string, unknown>> } }>).flatMap(
      (p) => p.PolicyDocument.Statement,
    ),
  );
}

describe('DeployRunnerStack', () => {
  const template = synth();

  it('is a manual-start MEDIUM privileged AL2023 project limited to one build', () => {
    template.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'edforge-deploy-runner',
      ConcurrentBuildLimit: 1,
      Environment: Match.objectLike({
        ComputeType: 'BUILD_GENERAL1_MEDIUM',
        PrivilegedMode: true,
        Image: Match.stringLikeRegexp('amazonlinux-x86_64-standard:5\\.0'),
        EnvironmentVariables: Match.arrayWith([
          Match.objectLike({ Name: 'RUNNER_PROFILE', Value: 'prod' }),
        ]),
      }),
      Source: Match.objectLike({
        Type: 'GITHUB',
        BuildSpec: 'buildspec-deploy.yml',
        ReportBuildStatus: false,
        Auth: { Type: 'CODECONNECTIONS', Resource: CONNECTION },
      }),
    });
  });

  it('has no webhook trigger', () => {
    const projects = template.findResources('AWS::CodeBuild::Project');
    for (const p of Object.values(projects)) {
      expect(p.Properties.Triggers).toEqual({ Webhook: false });
    }
  });

  it('scopes SSM reads to the profile prefix and keeps the customer-data deny', () => {
    const statements = policyStatements(template);
    const ssm = statements.find((s) => s.Sid === 'ReadProfileCdkParameters');
    expect(JSON.stringify(ssm?.Resource)).toContain('parameter/edforge/prod/cdk/*');
    expect(JSON.stringify(ssm?.Resource)).not.toContain('parameter/edforge/*');

    const deny = statements.find((s) => s.Sid === 'ExplicitDenyDirectCustomerDataAccess');
    expect(deny?.Effect).toBe('Deny');
    expect(deny?.Action).toEqual(expect.arrayContaining(['dynamodb:Scan', 'cognito-idp:Admin*', 'ssm:PutParameter']));
  });

  it('only assumes CDK bootstrap roles and attaches no managed admin policy', () => {
    const statements = policyStatements(template);
    const assume = statements.filter((s) => JSON.stringify(s.Action).includes('sts:AssumeRole'));
    expect(assume).toHaveLength(1);
    const resources = JSON.stringify(assume[0].Resource);
    expect(resources).not.toBe('"*"');
    expect(resources).toContain('cdk-*-deploy-role-*');

    const roles = template.findResources('AWS::IAM::Role');
    expect(JSON.stringify(roles)).not.toContain('AdministratorAccess');
    expect(JSON.stringify(roles)).not.toContain('PowerUserAccess');
  });

  it('rejects a malformed profile', () => {
    expect(() => synth('Prod; rm -rf')).toThrow(/invalid profile/);
  });
});
