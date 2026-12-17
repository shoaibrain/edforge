import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DeployRunnerStack } from './deploy-runner-stack';

const CONNECTION = 'example-connection-arn';

function synth(
  opts: { profile?: string; projectEnabled?: boolean; operators?: string[]; webhook?: boolean } = {},
): Template {
  const app = new cdk.App();
  const stack = new DeployRunnerStack(app, 'edforge-deploy-runner', {
    profile: opts.profile ?? 'prod',
    githubOwner: 'example',
    githubRepo: 'repo',
    connectionArn: CONNECTION,
    projectEnabled: opts.projectEnabled ?? true,
    operatorUserNames: opts.operators,
    webhook: { enabled: opts.webhook ?? false, allowedLogin: 'example', controlIssue: 42 },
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
      TimeoutInMinutes: 45,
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

  it('lets the post-deploy smoke read only its profile smoke parameters', () => {
    const statements = roleStatements(template);
    const smoke = statements.find((s) => s.Sid === 'ReadProfileSmokeParameters');
    expect(smoke?.Effect).toBe('Allow');
    expect(smoke?.Action).toBe('ssm:GetParameters');
    const resource = JSON.stringify(smoke?.Resource);
    expect(resource).toContain('parameter/edforge/prod/smoke/*');
    expect(resource).not.toContain('parameter/edforge/*');
    expect(resource).not.toContain('parameter/edforge/prod/*');

    const ssmReads = statements.filter((s) => s.Effect === 'Allow' && JSON.stringify(s.Action).includes('ssm:'));
    expect(ssmReads.map((s) => s.Sid).sort()).toEqual(['ReadNpmPublishToken', 'ReadProfileCdkParameters', 'ReadProfileSmokeParameters']);
    const npm = statements.find((s) => s.Sid === 'ReadNpmPublishToken');
    expect(npm?.Action).toBe('ssm:GetParameter');
    expect(JSON.stringify(npm?.Resource)).toContain('parameter/edforge/prod/npm/publish-token');
    const deny = statements.find((s) => s.Sid === 'ExplicitDenyDirectCustomerDataAccess');
    expect(deny?.Action).toEqual(expect.arrayContaining(['dynamodb:GetItem', 'dynamodb:Query', 'cognito-idp:ListUsers', 'ssm:DeleteParameter']));
  });

  it('grants the gates only read actions', () => {
    const statements = roleStatements(template);
    const health = statements.find((s) => s.Sid === 'ReadOnlyHealthCheck');
    const exportsRead = statements.find((s) => s.Sid === 'ExportImportersForPreflight');
    expect(exportsRead?.Action).toEqual(['cloudformation:ListImports', 'cloudformation:ListExports']);
    const tables = statements.find((s) => s.Sid === 'ReadTableMetadataForInspect');
    expect(tables?.Action).toBe('dynamodb:DescribeTable');
    expect(JSON.stringify(tables?.Resource)).toContain('table/edforge-*');
    const costAndLogs = statements.find((s) => s.Sid === 'ReadCostAndLogSizesForInspect');
    expect(costAndLogs?.Action).toEqual(['ce:GetCostAndUsage', 'logs:DescribeLogGroups']);
    const actions = [
      ...(health?.Action as string[]),
      ...(exportsRead?.Action as string[]),
      tables?.Action as string,
      ...(costAndLogs?.Action as string[]),
    ];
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

  it('keeps build artifacts in a private, TLS-only bucket that expires them after 30 days', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: Match.objectLike({
        ServerSideEncryptionConfiguration: [Match.objectLike({ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } })],
      }),
      LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ ExpirationInDays: 30, Status: 'Enabled' })]) },
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      }),
    });
    template.hasResourceProperties('AWS::CodeBuild::Project', {
      Artifacts: Match.objectLike({ Type: 'S3', Packaging: 'ZIP', NamespaceType: 'BUILD_ID' }),
    });
    const statements = roleStatements(template);
    const put = statements.find((s) => s.Sid === 'WriteOwnBuildArtifacts');
    expect(put?.Action).toBe('s3:PutObject');
    expect(JSON.stringify(put?.Resource)).toContain('RunnerArtifacts');
  });

  it('adds no webhook resources while the flag is off', () => {
    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.resourceCountIs('AWS::Lambda::Url', 0);
    template.resourceCountIs('AWS::Events::Rule', 0);
  });

  it('refuses the webhook without the project', () => {
    expect(() => synth({ projectEnabled: false, webhook: true })).toThrow(/needs the project/);
  });

  it('rejects a malformed profile', () => {
    expect(() => synth({ profile: 'Prod; rm -rf' })).toThrow(/invalid profile/);
  });
});

describe('DeployRunnerStack webhook bridge', () => {
  const template = synth({ webhook: true });
  const bridgeRole = () => {
    const roles = template.findResources('AWS::IAM::Role', {
      Properties: { RoleName: 'edforge-deploy-runner-webhook-prod' },
    });
    const [role] = Object.values(roles);
    return role.Properties.Policies[0].PolicyDocument.Statement as Array<Record<string, unknown>>;
  };

  it('is one small arm64 function with capped concurrency behind a public URL', () => {
    template.resourceCountIs('AWS::Lambda::Function', 1);
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-deploy-runner-webhook-prod',
      Runtime: 'nodejs22.x',
      Architectures: ['arm64'],
      MemorySize: 128,
      Timeout: 60,
      ReservedConcurrentExecutions: 2,
      Environment: {
        Variables: Match.objectLike({
          PROJECT_NAME: 'edforge-deploy-runner',
          RUNNER_PROFILE: 'prod',
          REPOSITORY: 'example/repo',
          ALLOWED_LOGIN: 'example',
          CONTROL_ISSUE: '42',
          SECRET_PARAM: '/edforge/prod/runner/webhook-secret',
          TOKEN_PARAM: '/edforge/prod/runner/github-token',
          SWITCH_PARAM: '/edforge/prod/runner/auto-deploy',
        }),
      },
    });
    template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' });
  });

  it('wires an EventBridge rule for terminal CodeBuild state changes to the same Lambda', () => {
    template.resourceCountIs('AWS::Events::Rule', 1);
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-deploy-runner-completion-prod',
      State: 'ENABLED',
      EventPattern: {
        source: ['aws.codebuild'],
        'detail-type': ['CodeBuild Build State Change'],
        detail: {
          'project-name': ['edforge-deploy-runner'],
          'build-status': ['SUCCEEDED', 'FAILED', 'STOPPED'],
        },
      },
      Targets: [
        Match.objectLike({
          RetryPolicy: { MaximumRetryAttempts: 2 },
        }),
      ],
    });
    template.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 'events.amazonaws.com',
    });
  });

  it('keeps no secret in the template', () => {
    const fns = template.findResources('AWS::Lambda::Function');
    const vars = Object.values(fns)[0].Properties.Environment.Variables as Record<string, string>;
    expect(Object.keys(vars).some((k) => /SECRET$|TOKEN$|PASSWORD/.test(k))).toBe(false);
  });

  it('can only start and read builds of the runner and read its three parameters', () => {
    const statements = bridgeRole();
    const allows = statements.filter((s) => s.Effect === 'Allow');
    expect(allows.map((s) => s.Sid)).toEqual(['StartAndReadRunnerBuilds', 'ReadWebhookSecrets', 'ReadWriteOwnerApprovals', 'ReadRunnerBuildLogs', 'WriteOwnLogs']);
    const build = allows.find((s) => s.Sid === 'StartAndReadRunnerBuilds');
    expect(build?.Action).toEqual(['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'codebuild:ListBuildsForProject']);
    expect(JSON.stringify(build?.Resource)).toContain('project/edforge-deploy-runner');
    const ssm = allows.find((s) => s.Sid === 'ReadWebhookSecrets');
    expect(ssm?.Action).toBe('ssm:GetParameter');
    const ssmResources = JSON.stringify(ssm?.Resource);
    expect(ssmResources).toContain('parameter/edforge/prod/runner/webhook-secret');
    expect(ssmResources).toContain('parameter/edforge/prod/runner/github-token');
    expect(ssmResources).toContain('parameter/edforge/prod/runner/auto-deploy');
    expect(ssmResources).not.toContain('*');
    const logRead = allows.find((s) => s.Sid === 'ReadRunnerBuildLogs');
    expect(logRead?.Action).toBe('logs:GetLogEvents');
    expect(JSON.stringify(logRead?.Resource)).toContain('/aws/codebuild/edforge-deploy-runner:log-stream:*');
    const deny = statements.find((s) => s.Sid === 'ExplicitDenyDirectCustomerDataAccess');
    expect(deny?.Action).toEqual(expect.arrayContaining(['dynamodb:*', 'cognito-idp:*', 'codebuild:UpdateProject', 'ssm:DeleteParameter']));
    // DR-059: the only parameters this function may write are the owner-approval records.
    const approvals = allows.find((s) => s.Sid === 'ReadWriteOwnerApprovals');
    expect(approvals?.Action).toEqual(['ssm:GetParameter', 'ssm:PutParameter']);
    expect(JSON.stringify(approvals?.Resource)).toContain('parameter/edforge/prod/runner/approvals/*');
    const putDeny = statements.find((s) => s.Sid === 'ExplicitDenyParameterWritesOutsideApprovals');
    expect(putDeny?.Effect).toBe('Deny');
    expect(putDeny?.Action).toBe('ssm:PutParameter');
    expect(JSON.stringify(putDeny?.NotResource)).toContain('parameter/edforge/prod/runner/approvals/*');
  });

  it('is trusted only by Lambda in its own account', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'edforge-deploy-runner-webhook-prod',
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: [
          Match.objectLike({
            Principal: { Service: 'lambda.amazonaws.com' },
            Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
          }),
        ],
      }),
    });
  });

  it('gives agents a user that can only invoke the webhook function', () => {
    template.hasResourceProperties('AWS::IAM::User', { UserName: 'edforge-deploy-trigger-prod' });
    template.resourceCountIs('AWS::IAM::AccessKey', 0);
    const policies = template.findResources('AWS::IAM::ManagedPolicy');
    const trigger = Object.values(policies).find(
      (p) => p.Properties.ManagedPolicyName === 'edforge-deploy-trigger-prod',
    );
    const stmts = trigger?.Properties.PolicyDocument.Statement as Array<Record<string, unknown>>;
    expect(stmts).toHaveLength(1);
    expect(stmts[0].Action).toBe('lambda:InvokeFunction');
    expect(JSON.stringify(stmts[0].Resource)).toContain('Function');
  });

  it('adds no separate IAM policy resources', () => {
    template.resourceCountIs('AWS::IAM::Policy', 0);
  });
});
