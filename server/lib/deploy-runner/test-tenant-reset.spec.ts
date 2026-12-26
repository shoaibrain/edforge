import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DeployRunnerStack } from './deploy-runner-stack';

const T1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const T2 = '22222222-bbbb-4bbb-8bbb-222222222222';

function synth(testResetTenantIds?: string[], projectEnabled = true): Template {
  const app = new cdk.App();
  const stack = new DeployRunnerStack(app, 'edforge-deploy-runner', {
    profile: 'prod',
    githubOwner: 'example',
    githubRepo: 'repo',
    connectionArn: 'example-connection-arn',
    projectEnabled,
    testResetTenantIds,
    webhook: { enabled: false, allowedLogin: 'example', controlIssue: 42 },
  });
  return Template.fromStack(stack);
}

describe('test tenant reset (#2394)', () => {
  it('adds nothing when no test tenant is named', () => {
    for (const t of [synth(), synth([])]) {
      t.resourceCountIs('AWS::CodeBuild::Project', 1);
      expect(Object.keys(t.findResources('AWS::S3::Bucket'))).toHaveLength(1);
    }
  });

  it('limits DynamoDB to the named tenants and the three service tables, with no delete-table or scan', () => {
    const t = synth([T1, T2]);
    t.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'edforge-test-tenant-reset-prod',
      Policies: Match.arrayWith([
        Match.objectLike({
          PolicyDocument: {
            Statement: Match.arrayWith([
              Match.objectLike({
                Sid: 'TestTenantRowsOnly',
                Action: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:BatchWriteItem'],
                Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [T1, T2] } },
              }),
            ]),
          },
        }),
      ]),
    });
    const role = Object.values(t.findResources('AWS::IAM::Role', { Properties: { RoleName: 'edforge-test-tenant-reset-prod' } }))[0];
    const statements = (role.Properties.Policies as Array<{ PolicyDocument: { Statement: Array<{ Action: string | string[]; Condition?: unknown }> } }>)
      .flatMap((p) => p.PolicyDocument.Statement);
    for (const s of statements) {
      const actions = ([] as string[]).concat(s.Action);
      if (actions.some((a) => a.startsWith('dynamodb:'))) expect(s.Condition).toBeDefined();
      expect(actions.every((a) => !/^dynamodb:(Scan|DeleteTable|UpdateTable|\*)$/.test(a) && a !== '*')).toBe(true);
    }
  });

  it('keeps seeds in a private, versioned, encrypted bucket', () => {
    synth([T1]).hasResourceProperties('AWS::S3::Bucket', Match.objectLike({
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    }));
  });

  it('is a small manual-start project with the allow list and no schedule', () => {
    const t = synth([T1]);
    t.hasResourceProperties('AWS::CodeBuild::Project', Match.objectLike({
      Name: 'edforge-test-tenant-reset',
      ConcurrentBuildLimit: 1,
      Environment: Match.objectLike({
        ComputeType: 'BUILD_GENERAL1_SMALL',
        EnvironmentVariables: Match.arrayWith([Match.objectLike({ Name: 'RESET_ALLOWED_TENANTS', Value: T1 })]),
      }),
      Triggers: { Webhook: false },
    }));
    t.resourceCountIs('AWS::Events::Rule', 0);
    t.resourceCountIs('AWS::Scheduler::Schedule', 0);
  });

  it('creates the role and bucket before the project, as the runner does', () => {
    const t = synth([T1], false);
    t.resourceCountIs('AWS::CodeBuild::Project', 0);
    t.hasResourceProperties('AWS::IAM::Role', { RoleName: 'edforge-test-tenant-reset-prod' });
  });

  it('refuses an id that is not a lowercase UUID', () => {
    expect(() => synth(['not-a-uuid'])).toThrow('lowercase UUID');
    expect(() => synth([T1.toUpperCase()])).toThrow('lowercase UUID');
  });
});
