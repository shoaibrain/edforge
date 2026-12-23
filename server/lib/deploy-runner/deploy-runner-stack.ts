import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { TestTenantReset } from './test-tenant-reset';
import { DeployWebhookBridge } from './webhook-bridge';

export const DEPLOY_RUNNER_PROJECT_NAME = 'edforge-deploy-runner';

export interface DeployRunnerStackProps extends cdk.StackProps {
  readonly profile: string;
  readonly githubOwner: string;
  readonly githubRepo: string;
  readonly connectionArn: string;
  /**
   * CodeBuild validates at CreateProject that the service role can use the
   * GitHub connection, so a role created in the same deploy fails on IAM
   * propagation. Deploy once with this false (role, policies, log group),
   * then again with it true (the project).
   */
  readonly projectEnabled: boolean;
  /** Existing IAM users allowed to start and watch runner builds. */
  readonly operatorUserNames?: string[];
  /**
   * GitHub issue-comment webhook that starts runner builds. Needs the project
   * (projectEnabled) and the SSM parameters named in webhook-bridge.ts.
   */
  readonly webhook?: {
    readonly enabled: boolean;
    readonly allowedLogin: string;
    readonly controlIssue: number;
  };
  /** #2394 — test tenants the reset project may write; empty or absent synthesizes nothing for it. */
  readonly testResetTenantIds?: readonly string[];
}

export class DeployRunnerStack extends cdk.Stack {
  public readonly role: iam.Role;
  public readonly operatorPolicy: iam.ManagedPolicy;
  public readonly project?: codebuild.Project;
  public readonly artifactBucket: s3.Bucket;
  public readonly webhookBridge?: DeployWebhookBridge;
  public readonly testReset?: TestTenantReset;

  constructor(scope: Construct, id: string, props: DeployRunnerStackProps) {
    super(scope, id, props);

    if (!/^[a-z][a-z0-9-]{1,31}$/.test(props.profile)) {
      throw new Error(`deploy-runner: invalid profile "${props.profile}"`);
    }

    const account = cdk.Stack.of(this).account;
    const partition = cdk.Stack.of(this).partition;
    const projectArn = cdk.Stack.of(this).formatArn({
      service: 'codebuild',
      resource: 'project',
      resourceName: DEPLOY_RUNNER_PROJECT_NAME,
    });

    // Each build's bundles and their SHA256SUMS, for byte-level comparisons.
    this.artifactBucket = new s3.Bucket(this, 'RunnerArtifacts', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: cdk.Duration.days(30), abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Deleted if the stack's creation rolls back, kept on a later stack delete.
    const logGroup = new logs.LogGroup(this, 'DeployRunnerLogs', {
      logGroupName: `/aws/codebuild/${DEPLOY_RUNNER_PROJECT_NAME}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    this.role = new iam.Role(this, 'DeployRunnerRole', {
      roleName: `${DEPLOY_RUNNER_PROJECT_NAME}-${props.profile}`,
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': account } },
      }),
      description: 'EdForge production deploy identity for the CodeBuild runner (CDK bootstrap roles only)',
      maxSessionDuration: cdk.Duration.hours(2),
      inlinePolicies: {
        DeployRunner: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'AssumeCdkBootstrapRolesOnly',
              actions: ['sts:AssumeRole'],
              resources: ['deploy', 'file-publishing', 'image-publishing', 'lookup'].map(
                (kind) => `arn:${partition}:iam::${account}:role/cdk-*-${kind}-role-*`,
              ),
            }),
            new iam.PolicyStatement({
              sid: 'ReadProfileCdkParameters',
              actions: ['ssm:GetParameter', 'ssm:GetParameters'],
              resources: [
                `arn:${partition}:ssm:*:${account}:parameter/cdk-bootstrap/*`,
                `arn:${partition}:ssm:*:${account}:parameter/edforge/${props.profile}/cdk/*`,
              ],
            }),
            new iam.PolicyStatement({
              // The post-deploy smoke's test-tenant sign-in (codebuild-run.sh smoke).
              sid: 'ReadProfileSmokeParameters',
              actions: ['ssm:GetParameters'],
              resources: [`arn:${partition}:ssm:*:${account}:parameter/edforge/${props.profile}/smoke/*`],
            }),
            new iam.PolicyStatement({
              // MODE=publish only (codebuild-run.sh cmd_publish): the npm token for @aibrains/shared-types.
              sid: 'ReadNpmPublishToken',
              actions: ['ssm:GetParameter'],
              resources: [`arn:${partition}:ssm:*:${account}:parameter/edforge/${props.profile}/npm/publish-token`],
            }),
            new iam.PolicyStatement({
              sid: 'CloudFormationReadDuringDeploy',
              actions: [
                'cloudformation:DescribeStacks',
                'cloudformation:DescribeStackEvents',
                'cloudformation:DescribeStackResources',
                'cloudformation:GetTemplate',
              ],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              sid: 'ExportImportersForPreflight',
              actions: ['cloudformation:ListImports', 'cloudformation:ListExports'],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              // scripts/operations/aws-monitor-check.sh after each stack.
              sid: 'ReadOnlyHealthCheck',
              actions: [
                'lambda:ListEventSourceMappings',
                'cloudwatch:DescribeAlarms',
                'cloudwatch:ListMetrics',
                'cloudwatch:GetMetricStatistics',
                'sqs:ListQueues',
                'sqs:GetQueueAttributes',
                'dynamodb:ListTables',
              ],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              // MODE=inspect (scripts/deploy/inspect.sh): per-table and per-index item counts, metadata only.
              // The explicit deny below keeps every item read (Scan, Query, GetItem) blocked.
              sid: 'ReadTableMetadataForInspect',
              actions: ['dynamodb:DescribeTable'],
              resources: [`arn:${partition}:dynamodb:*:${account}:table/edforge-*`],
            }),
            new iam.PolicyStatement({
              // MODE=inspect cost and logs: the bill by service and usage type, and log-group sizes.
              // Neither returns request, log-line or tenant data.
              sid: 'ReadCostAndLogSizesForInspect',
              actions: ['ce:GetCostAndUsage', 'logs:DescribeLogGroups'],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              sid: 'ReadOwnBuildsForDiffFirstGate',
              actions: ['codebuild:BatchGetBuilds'],
              resources: [projectArn],
            }),
            new iam.PolicyStatement({
              sid: 'WriteOwnBuildArtifacts',
              actions: ['s3:PutObject'],
              resources: [this.artifactBucket.arnForObjects('*')],
            }),
            new iam.PolicyStatement({
              sid: 'LocateOwnArtifactBucket',
              actions: ['s3:GetBucketAcl', 's3:GetBucketLocation'],
              resources: [this.artifactBucket.bucketArn],
            }),
            new iam.PolicyStatement({
              sid: 'WriteOwnBuildLogs',
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
            }),
            new iam.PolicyStatement({
              sid: 'UseGitHubConnection',
              actions: [
                'codeconnections:GetConnection',
                'codeconnections:GetConnectionToken',
                'codeconnections:UseConnection',
                'codestar-connections:GetConnection',
                'codestar-connections:GetConnectionToken',
                'codestar-connections:UseConnection',
              ],
              resources: [props.connectionArn],
            }),
            new iam.PolicyStatement({
              sid: 'ExplicitDenyDirectCustomerDataAccess',
              effect: iam.Effect.DENY,
              actions: [
                'dynamodb:GetItem',
                'dynamodb:BatchGetItem',
                'dynamodb:Query',
                'dynamodb:Scan',
                'dynamodb:PutItem',
                'dynamodb:UpdateItem',
                'dynamodb:DeleteItem',
                'cognito-idp:Admin*',
                'cognito-idp:ListUsers',
                'ssm:PutParameter',
                'ssm:DeleteParameter',
                'ssm:DeleteParameters',
              ],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    this.operatorPolicy = new iam.ManagedPolicy(this, 'DeployRunnerOperatorPolicy', {
      managedPolicyName: `${DEPLOY_RUNNER_PROJECT_NAME}-operator-${props.profile}`,
      description: 'Start, watch and stop edforge-deploy-runner builds (scripts/deploy-cloud.sh)',
      users: (props.operatorUserNames ?? []).map((name, i) =>
        iam.User.fromUserName(this, `Operator${i}`, name),
      ),
      statements: [
        new iam.PolicyStatement({
          sid: 'RunDeployRunnerBuilds',
          actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'codebuild:StopBuild'],
          resources: [projectArn],
        }),
        new iam.PolicyStatement({
          sid: 'ReadDeployRunnerLogs',
          actions: ['logs:DescribeLogStreams', 'logs:FilterLogEvents', 'logs:GetLogEvents', 'logs:StartLiveTail'],
          resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
        }),
      ],
    });

    new cdk.CfnOutput(this, 'DeployRunnerRoleName', { value: this.role.roleName });

    if (props.testResetTenantIds?.length) {
      this.testReset = new TestTenantReset(this, 'TestTenantReset', {
        profile: props.profile,
        githubOwner: props.githubOwner,
        githubRepo: props.githubRepo,
        connectionArn: props.connectionArn,
        tenantIds: props.testResetTenantIds,
        projectEnabled: props.projectEnabled,
      });
    }

    if (!props.projectEnabled) {
      if (props.webhook?.enabled) {
        throw new Error('deploy-runner: the webhook needs the project (CDK_PARAM_DEPLOY_RUNNER_PROJECT=true)');
      }
      return;
    }

    this.project = new codebuild.Project(this, 'DeployRunner', {
      projectName: DEPLOY_RUNNER_PROJECT_NAME,
      description: 'Manual-start EdForge CDK diff/deploy via scripts/deploy.sh (no webhook)',
      // All grants live in the role's inline policy, created in the earlier deploy.
      role: this.role.withoutPolicyUpdates(),
      source: codebuild.Source.gitHub({
        owner: props.githubOwner,
        repo: props.githubRepo,
        webhook: false,
        reportBuildStatus: false,
        cloneDepth: 1,
      }),
      buildSpec: codebuild.BuildSpec.fromSourceFilename('buildspec-deploy.yml'),
      environment: {
        buildImage: codebuild.LinuxBuildImage.AMAZON_LINUX_2023_5,
        computeType: codebuild.ComputeType.MEDIUM,
        privileged: true,
        environmentVariables: {
          RUNNER_PROFILE: { value: props.profile },
          RUNNER_PROJECT_NAME: { value: DEPLOY_RUNNER_PROJECT_NAME },
        },
      },
      cache: codebuild.Cache.local(codebuild.LocalCacheMode.CUSTOM, codebuild.LocalCacheMode.DOCKER_LAYER),
      concurrentBuildLimit: 1,
      timeout: cdk.Duration.minutes(45),
      queuedTimeout: cdk.Duration.minutes(30),
      logging: { cloudWatch: { logGroup } },
      artifacts: codebuild.Artifacts.s3({
        bucket: this.artifactBucket,
        path: 'builds',
        name: 'bundles.zip',
        includeBuildId: true,
        packageZip: true,
      }),
    });

    const cfnProject = this.project.node.defaultChild as codebuild.CfnProject;
    cfnProject.addPropertyOverride('Source.Auth', {
      Type: 'CODECONNECTIONS',
      Resource: props.connectionArn,
    });

    new cdk.CfnOutput(this, 'DeployRunnerProjectName', { value: this.project.projectName });

    if (props.webhook?.enabled) {
      this.webhookBridge = new DeployWebhookBridge(this, 'WebhookBridge', {
        profile: props.profile,
        projectName: DEPLOY_RUNNER_PROJECT_NAME,
        projectArn,
        repository: `${props.githubOwner}/${props.githubRepo}`,
        allowedLogin: props.webhook.allowedLogin,
        controlIssue: props.webhook.controlIssue,
      });
    }
  }
}
