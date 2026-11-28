import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DeployRunnerStack } from './deploy-runner-stack';

const CONNECTION = 'example-connection-arn';

function synth(opts: { profile?: string; projectEnabled?: boolean; operators?: string[] } = {}): Template {
  const app = new cdk.App();
  const stack = new DeployRunnerStack(app, 'edforge-deploy-runner', {
    profile: opts.profile ?? 'prod',
    githubOwner: 'example',
    githubRepo: 'repo',
    connectionArn: CONNECTION,
    projectEnabled: opts.projectEnabled ?? true,
    operatorUserNames: opts.operators,
  });
  return Template.fromStack(stack);
}

function roleStatements(template: Template): Array<Record<string, unknown>> {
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

  it('keeps every runner grant in the role itself, with no separate policy resource', () => {
    template.resourceCountIs('AWS::IAM::Policy', 0);
    const sids = roleStatements(template).map((s) => s.Sid);
    expect(sids).toEqual(expect.arrayContaining(['WriteOwnBuildLogs', 'UseGitHubConnection']));
  });

  it('scopes SSM reads to the profile prefix and keeps the customer-data deny', () => {
    const statements = roleStatements(template);
    const ssm = statements.find((s) => s.Sid === 'ReadProfileCdkParameters');
    expect(JSON.stringify(ssm?.Resource)).toContain('parameter/edforge/prod/cdk/*');
    expect(JSON.stringify(ssm?.Resource)).not.toContain('parameter/edforge/*');

    const deny = statements.find((s) => s.Sid === 'ExplicitDenyDirectCustomerDataAccess');
    expect(deny?.Effect).toBe('Deny');
    expect(deny?.Action).toEqual(expect.arrayContaining(['dynamodb:Scan', 'cognito-idp:Admin*', 'ssm:PutParameter']));
  });

  it('grants the gates only read actions', () => {
    const statements = roleStatements(template);
    const health = statements.find((s) => s.Sid === 'ReadOnlyHealthCheck');
    const exportsRead = statements.find((s) => s.Sid === 'ExportImportersForPreflight');
    expect(exportsRead?.Action).toEqual(['cloudformation:ListImports', 'cloudformation:ListExports']);
    const actions = [...(health?.Action as string[]), ...(exportsRead?.Action as string[])];
    for (const action of actions) {
      expect(action).toMatch(/:(List|Describe|Get)[A-Za-z]*$/);
    }
  });

  it('only assumes CDK bootstrap roles and attaches no managed admin policy', () => {
    const statements = roleStatements(template);
    const assume = statements.filter((s) => JSON.stringify(s.Action).includes('sts:AssumeRole'));
    expect(assume).toHaveLength(1);
    const resources = JSON.stringify(assume[0].Resource);
    expect(resources).not.toBe('"*"');
    expect(resources).toContain('cdk-*-deploy-role-*');

    const roles = template.findResources('AWS::IAM::Role');
    expect(JSON.stringify(roles)).not.toContain('AdministratorAccess');
    expect(JSON.stringify(roles)).not.toContain('PowerUserAccess');
  });

  it('trusts only CodeBuild from its own account', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: [
          Match.objectLike({
            Principal: { Service: 'codebuild.amazonaws.com' },
            Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
          }),
        ],
      }),
    });
  });

  it('creates the role, log group and operator policy without the project when the project is off', () => {
    const roleOnly = synth({ projectEnabled: false });
    roleOnly.resourceCountIs('AWS::CodeBuild::Project', 0);
    roleOnly.resourceCountIs('AWS::IAM::Role', 1);
    roleOnly.resourceCountIs('AWS::Logs::LogGroup', 1);
    roleOnly.resourceCountIs('AWS::IAM::ManagedPolicy', 1);
  });

  it('lets operators only start, watch and stop this project', () => {
    const withOperator = synth({ operators: ['example-operator'] });
    withOperator.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'edforge-deploy-runner-operator-prod',
      Users: ['example-operator'],
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'RunDeployRunnerBuilds',
            Action: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'codebuild:StopBuild'],
          }),
        ]),
      }),
    });
    const policies = withOperator.findResources('AWS::IAM::ManagedPolicy');
    expect(JSON.stringify(policies)).not.toMatch(/"Resource":"\*"/);
  });

  it('keeps the log group on stack delete but not on a failed create', () => {
    template.hasResource('AWS::Logs::LogGroup', {
      DeletionPolicy: 'RetainExceptOnCreate',
      UpdateReplacePolicy: 'Retain',
    });
  });

  it('rejects a malformed profile', () => {
    expect(() => synth({ profile: 'Prod; rm -rf' })).toThrow(/invalid profile/);
  });
});
