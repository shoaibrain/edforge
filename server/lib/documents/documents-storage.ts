/**
 * Document storage (#1842, story D1): the private bucket schools' scanned
 * papers live in, plus the malware scan that gates every read.
 *
 * Isolation is the same ABAC prefix the other buckets use (the service roles
 * may only touch tenants/${aws:PrincipalTag/tenant}/documents/*, granted in
 * tenant-template-stack). Reads are gated twice: the service refuses a
 * document that is not `ready`, and the role policy allows GetObject only on
 * objects tagged scan=clean, so an unscanned or failed scan stays unreadable.
 * The scanner is open-source ClamAV in a container Lambda (owner chose it over
 * GuardDuty on cost, 2026-12-15); definitions are refreshed every 6 hours.
 *
 * The bucket name follows the deterministic edforge-documents-<account>-<region>
 * convention; no CfnOutput or export (CLAUDE.md cross-stack pre-flight).
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';

export interface DocumentsStorageProps {
  /** Comma-separated origins already normalised and checked non-empty by the caller. */
  corsAllowedOrigins: string[];
}

export const documentsBucketName = (account: string, region: string): string => `edforge-documents-${account}-${region}`;

export class DocumentsStorage extends Construct {
  public readonly bucket: s3.Bucket;
  public readonly scanFunction: lambda.IFunction;
  public readonly definitionsFunction: lambda.IFunction;
  /** Scan errors + dead letters + definition refresh errors, summed per 5 minutes; the stack alarms on it. */
  public readonly failureMetric: cloudwatch.IMetric;

  constructor(scope: Construct, id: string, props: DocumentsStorageProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);

    const accessLogs = new s3.Bucket(this, 'AccessLogsBucket', {
      bucketName: `edforge-documents-access-logs-${stack.account}-${stack.region}`,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [{ id: 'expire-access-logs-90d', enabled: true, expiration: cdk.Duration.days(90) }],
    });

    this.bucket = new s3.Bucket(this, 'DocumentsBucket', {
      bucketName: documentsBucketName(stack.account, stack.region),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      enforceSSL: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 'documents-access-logs/',
      lifecycleRules: [
        { id: 'abort-incomplete-uploads', enabled: true, abortIncompleteMultipartUploadAfter: cdk.Duration.days(7) },
        { id: 'expire-noncurrent-90d', enabled: true, noncurrentVersionExpiration: cdk.Duration.days(90) },
        // #1798 M6: the scanner tags conversation attachments lifecycle=conv-attachments (the tenant id sits mid-key, so a prefix cannot select them); they go with the conversation, after 400 days.
        { id: 'expire-conversation-attachments-400d', enabled: true, tagFilters: { lifecycle: 'conv-attachments' }, expiration: cdk.Duration.days(400) },
        // #2372: a first-message file announced before its conversation exists is tagged lifecycle=conv-drafts; a send copies it under the conversation, so what stays here goes after 7 days, old versions a day later.
        { id: 'expire-conversation-drafts-7d', enabled: true, tagFilters: { lifecycle: 'conv-drafts' }, expiration: cdk.Duration.days(7), noncurrentVersionExpiration: cdk.Duration.days(1) },
      ],
      cors: [{
        allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
        allowedOrigins: props.corsAllowedOrigins,
        allowedHeaders: ['*'],
        exposedHeaders: ['ETag', 'x-amz-version-id'],
        maxAge: 3000,
        id: 'documents-browser-upload',
      }],
    });

    const image = path.join(__dirname, 'scanner');
    const common = {
      architecture: lambda.Architecture.X86_64,
      timeout: cdk.Duration.minutes(3),
      memorySize: 3008,
      ephemeralStorageSize: cdk.Size.gibibytes(2),
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: { DOCUMENTS_BUCKET: this.bucket.bucketName },
    };

    const deadLetters = new sqs.Queue(this, 'ScanDlq', { queueName: 'edforge-documents-scan-dlq', retentionPeriod: cdk.Duration.days(14), enforceSSL: true });

    this.scanFunction = new lambda.DockerImageFunction(this, 'ScanFunction', {
      ...common,
      functionName: 'edforge-documents-scan',
      code: lambda.DockerImageCode.fromImageAsset(image, { cmd: ['index.handler'] }),
      deadLetterQueue: deadLetters,
      retryAttempts: 2,
      description: 'ClamAV scan, byte-type check, image location strip and 96px copy of an uploaded document; tags it scan=clean|infected|rejected. Untagged objects are unreadable.',
    });
    // #1844 D3: it reads the exact version it scans, tags that version, rewrites an image without
    // its location metadata (in place, If-Match) and writes the 96px copy under .../derived/.
    // Still no delete and no list.
    this.scanFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:GetObjectVersion', 's3:GetObjectTagging', 's3:GetObjectVersionTagging', 's3:PutObject', 's3:PutObjectTagging', 's3:PutObjectVersionTagging'],
      resources: [`${this.bucket.bucketArn}/tenants/*/documents/*`],
    }));
    this.scanFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [`${this.bucket.bucketArn}/_system/clamav/*`],
    }));
    this.bucket.addEventNotification(s3.EventType.OBJECT_CREATED, new s3n.LambdaDestination(this.scanFunction), { prefix: 'tenants/' });

    this.definitionsFunction = new lambda.DockerImageFunction(this, 'DefinitionsFunction', {
      ...common,
      functionName: 'edforge-documents-clamav-definitions',
      timeout: cdk.Duration.minutes(10),
      code: lambda.DockerImageCode.fromImageAsset(image, { cmd: ['index.updateDefinitions'] }),
      retryAttempts: 1,
      description: 'Refreshes the ClamAV definitions into s3://<documents>/_system/clamav/ every 6 hours.',
    });
    this.definitionsFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject'],
      resources: [`${this.bucket.bucketArn}/_system/clamav/*`],
    }));
    new events.Rule(this, 'DefinitionsSchedule', {
      ruleName: 'edforge-documents-clamav-definitions',
      schedule: events.Schedule.rate(cdk.Duration.hours(6)),
      targets: [new eventsTargets.LambdaFunction(this.definitionsFunction)],
    });

    const period = cdk.Duration.minutes(5);
    this.failureMetric = new cloudwatch.MathExpression({
      expression: 'FILL(scan, 0) + FILL(defs, 0) + FILL(dlq, 0)',
      usingMetrics: {
        scan: this.scanFunction.metricErrors({ period, statistic: 'Sum' }),
        defs: this.definitionsFunction.metricErrors({ period, statistic: 'Sum' }),
        dlq: deadLetters.metricApproximateNumberOfMessagesVisible({ period }),
      },
      period,
      label: 'Document pipeline failures',
    });
  }
}
