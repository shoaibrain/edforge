import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export const TEST_RESET_PROJECT_NAME = 'edforge-test-tenant-reset';
export const RESET_TABLES = ['edforge-identity-basic', 'edforge-academics-basic', 'edforge-finance-basic'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface TestTenantResetProps {
  readonly profile: string;
  readonly githubOwner: string;
  readonly githubRepo: string;
  readonly connectionArn: string;
  /**
   * #2394 — the only tenants a reset build can write. The role's DynamoDB
   * grant is limited to these partition keys, so a wrong id at build start,
   * or a bug, cannot reach any other tenant's rows (the pilot's included).
   */
  readonly tenantIds: readonly string[];
  /** As DeployRunnerStackProps.projectEnabled: role and bucket first, project in a later deploy. */
  readonly projectEnabled: boolean;
}

/**
 * Resets an internal test tenant to its seed without an operator laptop: a
 * CodeBuild project that runs scripts/tenant/demo-reset.ts against a seed kept
 * in its own bucket (`seeds/<tenantId>/`). demo-reset still refuses a tenant
 * not tagged `internal-*` or a wrong `--confirm-name`; this construct adds the
 * IAM fence on top. No schedule: a build is started by hand or by a test run.
 */
export class TestTenantReset extends Construct {
  public readonly role: iam.Role;
  public readonly seedBucket: s3.Bucket;
  public readonly project?: codebuild.Project;

  constructor(scope: Construct, id: string, props: TestTenantResetProps) {
    super(scope, id);
    if (props.tenantIds.length === 0) throw new Error('test-tenant-reset: no test tenant ids');
    for (const t of props.tenantIds) {
      if (!UUID.test(t)) throw new Error('test-tenant-reset: a test tenant id is not a lowercase UUID');
    }

    const stack = cdk.Stack.of(this);
    const tableArns = RESET_TABLES.map((t) => stack.formatArn({ service: 'dynamodb', resource: 'table', resourceName: t }));

    this.seedBucket = new s3.Bucket(this, 'Seeds', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ noncurrentVersionExpiration: cdk.Duration.days(30), abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/codebuild/${TEST_RESET_PROJECT_NAME}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    this.role = new iam.Role(this, 'Role', {
      roleName: `${TEST_RESET_PROJECT_NAME}-${props.profile}`,
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      inlinePolicies: {
        reset: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'TestTenantRowsOnly',
              actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:BatchWriteItem'],
              resources: tableArns,
              conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [...props.tenantIds] } },
            }),
            new iam.PolicyStatement({
              sid: 'ReadSeeds',
              actions: ['s3:GetObject', 's3:ListBucket'],
              resources: [this.seedBucket.bucketArn, this.seedBucket.arnForObjects('seeds/*')],
            }),
            new iam.PolicyStatement({
              sid: 'Logs',
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
            }),
            new iam.PolicyStatement({
              sid: 'Source',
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
          ],
        }),
      },
    });

    new cdk.CfnOutput(stack, 'TestResetSeedBucket', { value: this.seedBucket.bucketName });
    if (!props.projectEnabled) return;

    this.project = new codebuild.Project(this, 'Project', {
      projectName: TEST_RESET_PROJECT_NAME,
      description: 'Resets an internal test tenant to its seed (scripts/tenant/demo-reset.ts). Manual start only.',
      role: this.role.withoutPolicyUpdates(),
      source: codebuild.Source.gitHub({ owner: props.githubOwner, repo: props.githubRepo, webhook: false, reportBuildStatus: false, cloneDepth: 1 }),
      buildSpec: codebuild.BuildSpec.fromSourceFilename('buildspec-test-reset.yml'),
      environment: {
        buildImage: codebuild.LinuxBuildImage.AMAZON_LINUX_2023_5,
        computeType: codebuild.ComputeType.SMALL,
        environmentVariables: {
          RESET_ALLOWED_TENANTS: { value: props.tenantIds.join(',') },
          SEED_BUCKET: { value: this.seedBucket.bucketName },
        },
      },
      concurrentBuildLimit: 1,
      timeout: cdk.Duration.minutes(20),
      queuedTimeout: cdk.Duration.minutes(30),
      logging: { cloudWatch: { logGroup } },
    });
    (this.project.node.defaultChild as codebuild.CfnProject).addPropertyOverride('Source.Auth', { Type: 'CODECONNECTIONS', Resource: props.connectionArn });
  }
}
