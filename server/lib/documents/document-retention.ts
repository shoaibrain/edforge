/**
 * #1850 (D9) — the daily student-document retention sweep (handler in
 * retention/handler.ts). It runs in report mode until
 * CDK_PARAM_DOCUMENT_RETENTION_MODE=delete is deployed; its errors are a term
 * of the existing analytics functions alarm (no alarm of its own).
 *
 * The role may list the documents bucket under `tenants/`, delete objects only
 * under `tenants/<tenant>/documents/`, and Query/DeleteItem only in tenant
 * partitions of the academics table.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { ScheduledLambda } from '../cdk-patterns/scheduled-lambda';

export const DOCUMENT_RETENTION_FUNCTION_NAME = 'edforge-documents-retention';
const TENANT_UUID_PATTERN = '????????-????-????-????-????????????';

export interface DocumentRetentionProps {
  readonly bucketName: string;
  readonly academicsTableName?: string;
  readonly identityTableName?: string;
  /** 'delete' turns deletion on; anything else is report-only. */
  readonly mode?: string;
  /** Days a removed document is kept before it goes (at least 30). */
  readonly recycleDays?: string;
}

export class DocumentRetention extends Construct {
  public readonly fn: lambda.IFunction;

  constructor(scope: Construct, id: string, props: DocumentRetentionProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const table = props.academicsTableName ?? 'edforge-academics-basic';
    const identityTable = props.identityTableName ?? 'edforge-identity-basic';
    const scheduled = new ScheduledLambda(this, 'Fn', {
      // 03:00 Asia/Kathmandu.
      schedule: 'cron(15 21 * * ? *)',
      timezone: 'UTC',
      lambdaProps: {
        functionName: DOCUMENT_RETENTION_FUNCTION_NAME,
        runtime: lambda.Runtime.NODEJS_22_X,
        entry: path.join(__dirname, 'retention/handler.ts'),
        handler: 'handler',
        memorySize: 256,
        timeout: cdk.Duration.minutes(10),
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          ACADEMICS_TABLE_NAME: table,
          IDENTITY_TABLE_NAME: identityTable,
          DOCUMENTS_BUCKET: props.bucketName,
          DOCUMENT_RETENTION_MODE: props.mode === 'delete' ? 'delete' : 'report',
          ...(props.recycleDays && { DOCUMENT_RECYCLE_DAYS: props.recycleDays }),
        },
        description: 'Daily: removes student-document uploads pending over a day and removed documents past the recycle window (report-only unless mode=delete).',
      },
    });
    this.fn = scheduled.lambda;
    const bucketArn = `arn:aws:s3:::${props.bucketName}`;
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'],
      resources: [bucketArn],
      conditions: { StringLike: { 's3:prefix': ['tenants/', 'tenants/*'] } },
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:DeleteObject'], resources: [`${bucketArn}/tenants/*/documents/*`] }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:Query', 'dynamodb:DeleteItem'],
      resources: [`arn:aws:dynamodb:${stack.region}:${stack.account}:table/${table}`],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [TENANT_UUID_PATTERN] } },
    }));
    // Tenant discovery only: the sweep reads tenantId from METADATA rows, the same scan the analytics rollup runs.
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:Scan'],
      resources: [`arn:aws:dynamodb:${stack.region}:${stack.account}:table/${identityTable}`],
    }));
  }
}
