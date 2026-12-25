/**
 * Cost-redesign C7.1/C7.2 — the tenant lifecycle on two functions instead of
 * SBT's CodeBuild script jobs (sprint-7-analysis.md, D7.1–D7.6).
 *
 * The functions listen on the SBT bus for the request events and answer with
 * the script job's exact success/failure envelopes, so SBT's registration
 * service and the tenant seeder keep working unchanged. Source and detail
 * types come from the `IEventManager` instance, never from literals.
 */
import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import { Construct } from 'constructs';
import type * as sbt from '@cdklabs/sbt-aws';
import { documentsBucketName } from '../documents/documents-storage';
import { TENANT_UUID_PATTERN } from './plan-clock';

/** #1981 sibling — identity's event when a TenantAdmin asks for a copy of the school's data. */
export const DATA_EXPORT_REQUESTED = { source: 'edforge.identity-service', detailType: 'TenantDataExportRequested' } as const;
/** Platform-table access by the lifecycle functions stays in tenant partitions (bare tenant UUIDs). */
const tenantPartitions = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [TENANT_UUID_PATTERN] } };

/** SNS topic the CodeBuild alarm used and the functions now publish refusals and failures to (core-appplane owns it). */
export const PROVISIONING_ALERT_TOPIC_NAME = 'edforge-provisioning-alerts';
/** Per-tenant alert topics: `${prefix}${tenantId}` (provision-tenant.sh, migrate-tenant-alert-topics.ts). */
export const TENANT_ALERT_TOPIC_PREFIX = 'edforge-alerts-tenant-';
export const TENANT_PROVISIONER_FUNCTION_NAME = 'edforge-tenant-provisioner';
export const TENANT_DEPROVISIONER_FUNCTION_NAME = 'edforge-tenant-deprovisioner';
export const SIGNUP_PROVISIONER_FUNCTION_NAME = 'edforge-signup-provisioner';
export const TENANT_OFFBOARDING_FUNCTION_NAME = 'edforge-tenant-offboarding';

/** What the sign-up provisioner needs to call the control plane as SBT's machine client. */
export interface SignupProvisionerProps {
  readonly platformTableName: string;
  readonly platformTableArn: string;
  readonly controlPlaneApiUrl: string;
  readonly tokenEndpoint: string;
  readonly machineClientId: string;
  /** The control-plane user pool that holds the machine client; its secret is read from there at run time. */
  readonly machineUserPoolId: string;
  /** The one scope the token asks for: SBT's tenant-write scope. */
  readonly machineClientScope: string;
}

export interface TenantLifecycleLambdasProps {
  readonly eventManager: sbt.IEventManager;
  /** The stack whose TenantUserpoolId / UserPoolClientId outputs the functions read at runtime (it depends on this stack, so it cannot be imported). */
  readonly tenantStackName: string;
  /** API-B base URL, carried in `tenantConfig.apiGatewayUrl` as the script carried API-A's. */
  readonly tenantApiUrl: string;
  readonly tableNames: { readonly identity: string; readonly academics: string; readonly finance: string };
  /** #1981 — the platform table that holds each tenant's offboarding record. */
  readonly platformTable: { readonly name: string; readonly arn: string };
  /** Public sign-up hand-off; omitted until the sign-up approval function exists. */
  readonly signup?: SignupProvisionerProps;
}

export class TenantLifecycleLambdas extends Construct {
  public readonly provisioner: lambda.Function;
  public readonly deprovisioner: lambda.Function;
  public readonly offboarding: lambda.Function;
  public readonly signupProvisioner?: lambda.Function;

  constructor(scope: Construct, id: string, props: TenantLifecycleLambdasProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const em = props.eventManager;
    const bus = events.EventBus.fromEventBusName(this, 'SbtBus', em.busName);
    const provisioningAlertTopicArn = stack.formatArn({ service: 'sns', resource: PROVISIONING_ALERT_TOPIC_NAME });
    const tenantAlertTopicArns = stack.formatArn({ service: 'sns', resource: `${TENANT_ALERT_TOPIC_PREFIX}*` });
    const userPools = stack.formatArn({ service: 'cognito-idp', resource: 'userpool', resourceName: '*', arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });
    const tenantStack = stack.formatArn({ service: 'cloudformation', resource: 'stack', resourceName: `${props.tenantStackName}/*`, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });
    const tableArn = (name: string) => stack.formatArn({ service: 'dynamodb', resource: 'table', resourceName: name, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });

    const commonEnvironment = {
      EVENT_BUS_NAME: em.busName,
      EVENT_SOURCE: em.applicationPlaneEventSource,
      TENANT_STACK_NAME: props.tenantStackName,
      PROVISIONING_ALERT_TOPIC_ARN: provisioningAlertTopicArn,
      TENANT_ALERT_TOPIC_PREFIX,
    };

    this.provisioner = new lambdaNodejs.NodejsFunction(this, 'Provisioner', {
      functionName: TENANT_PROVISIONER_FUNCTION_NAME,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/tenant-lifecycle/provisioner.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(60),
      memorySize: 256,
      logRetention: logs.RetentionDays.ONE_MONTH,
      description: 'Cost-redesign C7.1 — provisions a BASIC tenant on sbt_aws_onboardingRequest (Cognito user, group, alert topic) and emits sbt_aws_provisionSuccess.',
      environment: {
        ...commonEnvironment,
        SUCCESS_DETAIL_TYPE: em.events.provisionSuccess.detailType,
        FAILURE_DETAIL_TYPE: em.events.provisionFailure.detailType,
        TENANT_API_URL: props.tenantApiUrl,
      },
    });

    // CORE-13.B06 — analytics tables and PDF buckets have fixed, deterministic
    // names (analytics-stack), so no cross-stack export is needed. #1981 adds
    // the documents bucket (same convention): deletion now covers uploads too.
    const analyticsTables = ['edforge-analytics', 'edforge-user-session-events'];
    const pdfsBucket = `edforge-pdfs-${stack.account}-${stack.region}`;
    const pdfAssetsBucket = `edforge-pdf-assets-${stack.account}-${stack.region}`;
    const documentsBucket = documentsBucketName(stack.account, stack.region);
    const tenantObjectBuckets = [pdfsBucket, pdfAssetsBucket, documentsBucket];
    // Report CSVs (IEMIS Flash I/II, student rows) live in the analytics-stack
    // reporting buckets under `tenant=<tid>/`; school deletion empties them too.
    const tenantReportBuckets = [`edforge-reports-staging-${stack.account}-${stack.region}`, `edforge-reports-archive-${stack.account}-${stack.region}`];
    const bucketArn = (b: string, key?: string) => `arn:${stack.partition}:s3:::${b}${key === undefined ? '' : `/${key}`}`;
    this.deprovisioner = new lambdaNodejs.NodejsFunction(this, 'Deprovisioner', {
      functionName: TENANT_DEPROVISIONER_FUNCTION_NAME,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/tenant-lifecycle/deprovisioner.ts'),
      handler: 'handler',
      timeout: cdk.Duration.minutes(10),
      memorySize: 512,
      logRetention: logs.RetentionDays.ONE_MONTH,
      description: 'Cost-redesign C7.2 — deprovisions a BASIC tenant on sbt_aws_offboardingRequest (default-deny for production) and emits sbt_aws_deprovisionSuccess.',
      environment: {
        ...commonEnvironment,
        SUCCESS_DETAIL_TYPE: em.events.deprovisionSuccess.detailType,
        FAILURE_DETAIL_TYPE: em.events.deprovisionFailure.detailType,
        IDENTITY_TABLE_NAME: props.tableNames.identity,
        ACADEMICS_TABLE_NAME: props.tableNames.academics,
        FINANCE_TABLE_NAME: props.tableNames.finance,
        ANALYTICS_TABLE_NAME: analyticsTables[0],
        USER_SESSION_EVENTS_TABLE_NAME: analyticsTables[1],
        TENANT_OBJECT_BUCKETS: tenantObjectBuckets.join(','),
        TENANT_REPORT_BUCKETS: tenantReportBuckets.join(','),
        PLATFORM_TABLE_NAME: props.platformTable.name,
      },
    });

    for (const [fn, request, ruleName] of [
      [this.provisioner, em.events.onboardingRequest, TENANT_PROVISIONER_FUNCTION_NAME],
      [this.deprovisioner, em.events.offboardingRequest, TENANT_DEPROVISIONER_FUNCTION_NAME],
    ] as const) {
      new events.Rule(this, `${fn.node.id}Rule`, {
        ruleName,
        description: `${request.detailType} → ${fn.node.id}`,
        eventBus: bus,
        eventPattern: { source: [request.source], detailType: [request.detailType] },
        targets: [new targets.LambdaFunction(fn, { retryAttempts: 2, maxEventAge: cdk.Duration.minutes(15) })],
      });
      fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['events:PutEvents'], resources: [bus.eventBusArn] }));
      fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [tenantStack] }));
      fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [provisioningAlertTopicArn] }));
    }

    this.provisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminCreateUser', 'cognito-idp:AdminGetUser', 'cognito-idp:CreateGroup', 'cognito-idp:AdminAddUserToGroup'],
        resources: [userPools],
      }),
    );
    this.provisioner.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:CreateTopic', 'sns:Subscribe'], resources: [tenantAlertTopicArns] }));

    this.deprovisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:ListUsersInGroup', 'cognito-idp:ListUsers', 'cognito-idp:AdminDeleteUser', 'cognito-idp:DeleteGroup'],
        resources: [userPools],
      }),
    );
    this.deprovisioner.addToRolePolicy(new iam.PolicyStatement({ actions: ['dynamodb:GetItem'], resources: [tableArn(props.tableNames.identity)] }));
    this.deprovisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [props.tableNames.identity, props.tableNames.academics, props.tableNames.finance].map(tableArn),
      }),
    );
    // The code only deletes. BatchWriteItem also allows puts, so the request may name no attribute but the key:
    // a put of a key-only row is all that is left, and nothing trusts one. Kept off the Query statement, whose
    // ProjectionExpression names other attributes.
    this.deprovisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:BatchWriteItem'],
        resources: [props.tableNames.identity, props.tableNames.academics, props.tableNames.finance].map(tableArn),
        conditions: { 'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['tenantId', 'entityKey'] } },
      }),
    );
    this.deprovisioner.addToRolePolicy(new iam.PolicyStatement({ actions: ['dynamodb:Query', 'dynamodb:BatchWriteItem'], resources: analyticsTables.map(tableArn) }));
    this.deprovisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucketVersions'],
        resources: tenantObjectBuckets.map((b) => `arn:${stack.partition}:s3:::${b}`),
        conditions: { StringLike: { 's3:prefix': ['tenants/*'] } },
      }),
    );
    this.deprovisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
        resources: tenantObjectBuckets.map((b) => `arn:${stack.partition}:s3:::${b}/tenants/*`),
      }),
    );
    this.deprovisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucketVersions'],
        resources: tenantReportBuckets.map((b) => bucketArn(b)),
        conditions: { StringLike: { 's3:prefix': ['tenant=*'] } },
      }),
    );
    this.deprovisioner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
        resources: tenantReportBuckets.map((b) => bucketArn(b, 'tenant=*')),
      }),
    );
    this.deprovisioner.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:DeleteTopic'], resources: [tenantAlertTopicArns] }));
    // #1981 — read the offboarding gate, write the deletion receipt.
    this.deprovisioner.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [props.platformTable.arn], conditions: tenantPartitions,
    }));
    // #1858 B4 — the school's public QR verify rows; each delete is conditioned on the row's tenantId.
    this.deprovisioner.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:DeleteItem'], resources: [props.platformTable.arn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['DOC_VERIFY#*'] } },
    }));

    this.offboarding = this.createOffboarding(props, { pdfsBucket, pdfAssetsBucket, documentsBucket }, provisioningAlertTopicArn, tableArn, bucketArn);
    // The school's own export: identity puts the request on the SBT bus; the tenant id comes from the caller's verified token there.
    new events.Rule(this, 'DataExportRule', {
      ruleName: 'edforge-tenant-data-export',
      description: `${DATA_EXPORT_REQUESTED.detailType} → ${TENANT_OFFBOARDING_FUNCTION_NAME} (school-export)`,
      eventBus: bus,
      eventPattern: { source: [DATA_EXPORT_REQUESTED.source], detailType: [DATA_EXPORT_REQUESTED.detailType], account: [stack.account] },
      targets: [new targets.LambdaFunction(this.offboarding, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.minutes(15),
        event: events.RuleTargetInput.fromObject({
          action: 'school-export',
          tenantId: events.EventField.fromPath('$.detail.tenantId'),
          requestId: events.EventField.fromPath('$.detail.requestId'),
          requestedBy: events.EventField.fromPath('$.detail.requestedBy'),
        }),
      })],
    });

    if (props.signup) this.signupProvisioner = this.createSignupProvisioner(props.signup, bus, provisioningAlertTopicArn);
  }

  /**
   * #1981 — school offboarding and data export, invoked by the operator
   * script, and by one event rule for a school's own copy (school-export). Its role
   * reads the three service tables and the tenant's identity METADATA row,
   * reads and writes offboarding records on the platform table, reads clean
   * documents and branding under `tenants/`, and writes archives only under
   * `tenants/*\/offboarding-export/` and `tenants/*\/data-export/` in the pdfs
   * bucket. No alarm of its own: the alarm metric-math limit is reached on
   * edforge-control-plane-functions-errors, the operator sees a failure in
   * the script's answer, and the function also publishes it to the
   * provisioning-alerts topic.
   */
  private createOffboarding(
    props: TenantLifecycleLambdasProps,
    buckets: { pdfsBucket: string; pdfAssetsBucket: string; documentsBucket: string },
    alertTopicArn: string,
    tableArn: (name: string) => string,
    bucketArn: (b: string, key?: string) => string,
  ): lambda.Function {
    const fn = new lambdaNodejs.NodejsFunction(this, 'Offboarding', {
      functionName: TENANT_OFFBOARDING_FUNCTION_NAME,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/tenant-lifecycle/offboarding.ts'),
      handler: 'handler',
      timeout: cdk.Duration.minutes(15),
      memorySize: 1024,
      logRetention: logs.RetentionDays.ONE_MONTH,
      description: '#1981 — school offboarding (read-only soft state, retention window) and full data export, invoked by scripts/tenant/offboarding.ts.',
      environment: {
        IDENTITY_TABLE_NAME: props.tableNames.identity,
        ACADEMICS_TABLE_NAME: props.tableNames.academics,
        FINANCE_TABLE_NAME: props.tableNames.finance,
        PLATFORM_TABLE_NAME: props.platformTable.name,
        EXPORT_BUCKET: buckets.pdfsBucket,
        DOCUMENTS_BUCKET: buckets.documentsBucket,
        BRANDING_BUCKET: buckets.pdfAssetsBucket,
        PROVISIONING_ALERT_TOPIC_ARN: alertTopicArn,
      },
    });
    const serviceTables = [props.tableNames.identity, props.tableNames.academics, props.tableNames.finance].map(tableArn);
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['dynamodb:Query', 'dynamodb:GetItem'], resources: serviceTables }));
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['dynamodb:GetItem', 'dynamodb:PutItem'], resources: [props.platformTable.arn], conditions: tenantPartitions }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'],
      resources: [buckets.documentsBucket, buckets.pdfAssetsBucket, buckets.pdfsBucket].map((b) => bucketArn(b)),
      conditions: { StringLike: { 's3:prefix': ['tenants/*'] } },
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:GetObjectTagging'],
      resources: [bucketArn(buckets.documentsBucket, 'tenants/*/documents/*'), bucketArn(buckets.pdfAssetsBucket, 'tenants/*')],
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject', 's3:PutObjectTagging', 's3:AbortMultipartUpload', 's3:DeleteObject'],
      resources: [bucketArn(buckets.pdfsBucket, 'tenants/*/offboarding-export/*'), bucketArn(buckets.pdfsBucket, 'tenants/*/data-export/*')],
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [alertTopicArn] }));
    return fn;
  }

  /**
   * Public sign-up hand-off. Its role holds: GetItem on the platform table
   * limited to SIGNUP# keys, PutEvents on the SBT bus, Publish on the
   * provisioning-alerts topic, and DescribeUserPoolClient on the control-plane pool
   * (to read the machine client secret, with no stored copy). Nothing else; it never
   * writes the platform table.
   */
  private createSignupProvisioner(signup: SignupProvisionerProps, bus: events.IEventBus, alertTopicArn: string): lambda.Function {
    const fn = new lambdaNodejs.NodejsFunction(this, 'SignupProvisioner', {
      functionName: SIGNUP_PROVISIONER_FUNCTION_NAME,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/tenant-lifecycle/signup-handler.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      logRetention: logs.RetentionDays.ONE_MONTH,
      description: 'Registers a tenant through POST /tenant-registrations for a verified public sign-up (SignupApproved). Refuses anything not approved and verified.',
      environment: {
        PLATFORM_TABLE_NAME: signup.platformTableName,
        EVENT_BUS_NAME: bus.eventBusName,
        CONTROL_PLANE_API_URL: signup.controlPlaneApiUrl,
        TOKEN_ENDPOINT: signup.tokenEndpoint,
        MACHINE_CLIENT_ID: signup.machineClientId,
        MACHINE_CLIENT_SCOPE: signup.machineClientScope,
        MACHINE_USER_POOL_ID: signup.machineUserPoolId,
        PROVISIONING_ALERT_TOPIC_ARN: alertTopicArn,
        // #2396: operator test sign-up addresses, tagged internal-dev-rehearsal. Unset = every sign-up is production.
        ...(process.env.CDK_PARAM_TEST_SIGNUP_EMAILS ? { TEST_SIGNUP_EMAILS: process.env.CDK_PARAM_TEST_SIGNUP_EMAILS } : {}),
      },
    });

    // An event that outlives its retries must never vanish: it parks here and the alarm tells the operator.
    const dlq = new sqs.Queue(this, 'SignupProvisionerDlq', {
      queueName: `${SIGNUP_PROVISIONER_FUNCTION_NAME}-dlq`,
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });
    // No alarm of its own (alarm budget, cost-redesign C0.4): analytics-stack folds this queue's depth into edforge-control-plane-functions-errors.

    new events.Rule(this, 'SignupProvisionerRule', {
      ruleName: SIGNUP_PROVISIONER_FUNCTION_NAME,
      description: 'edforge.signup SignupApproved → signup provisioner',
      eventBus: bus,
      eventPattern: { source: ['edforge.signup'], detailType: ['SignupApproved'] },
      targets: [new targets.LambdaFunction(fn, { retryAttempts: 2, maxEventAge: cdk.Duration.minutes(15), deadLetterQueue: dlq })],
    });
    // The rule's DLQ covers delivery only; this covers a run that was accepted and then failed.
    fn.configureAsyncInvoke({ onFailure: new destinations.SqsDestination(dlq) });

    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [signup.platformTableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SIGNUP#*'] } },
      }),
    );
    // The provisioning claim only: two attributes on SIGNUP# rows.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [signup.platformTableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SIGNUP#*'] },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'provisionClaim', 'provisionClaimedAt'] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['events:PutEvents'],
        resources: [bus.eventBusArn],
        conditions: { StringEquals: { 'events:source': 'edforge.signup', 'events:detail-type': 'SignupProvisionRefused' } },
      }),
    );
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [alertTopicArn] }));
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:DescribeUserPoolClient'],
        resources: [cdk.Stack.of(this).formatArn({ service: 'cognito-idp', resource: 'userpool', resourceName: signup.machineUserPoolId })],
      }),
    );
    return fn;
  }
}
