import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';
import * as path from 'path';
import { ScheduledTarget } from '../cdk-patterns/scheduled-target';

export interface CoreReconcileProps {
  readonly tier: string;
  readonly userPool: cognito.IUserPool;
}

/** 01:15 Asia/Kathmandu: overnight, when nobody is changing access. */
export const CORE_RECONCILE_SCHEDULE = 'cron(15 1 * * ? *)';
export const CORE_RECONCILE_TIMEZONE = 'Asia/Kathmandu';

/**
 * CORE-10.B05 — the nightly, read-only IAM reconciliation (R1–R12) over every
 * tenant, publishing per-check counts. Read-only by construction: the role
 * can query and get the identity and academics tables, list the tenant pool's
 * groups and users, and read metrics; nothing else.
 */
export class CoreReconcile extends Construct {
  public readonly fn: lambdaNodejs.NodejsFunction;

  constructor(scope: Construct, id: string, props: CoreReconcileProps) {
    super(scope, id);
    const { region, account } = cdk.Stack.of(this);
    const tier = props.tier.toLowerCase();
    const identityTable = `edforge-identity-${tier}`;
    const academicsTable = `edforge-academics-${tier}`;
    const tableArn = (name: string) => `arn:aws:dynamodb:${region}:${account}:table/${name}`;

    this.fn = new lambdaNodejs.NodejsFunction(this, 'Function', {
      functionName: `edforge-core-reconcile-${tier}`,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/handler.ts'),
      handler: 'handler',
      memorySize: 512,
      timeout: cdk.Duration.minutes(10),
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: { IDENTITY_TABLE: identityTable, ACADEMICS_TABLE: academicsTable, USER_POOL_ID: props.userPool.userPoolId },
      description: 'CORE-10.B05: nightly read-only IAM reconciliation (R1-R12) publishing per-check counts to EdForge/Core.',
    });

    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadTenantTables',
      actions: ['dynamodb:Query', 'dynamodb:GetItem'],
      resources: [tableArn(identityTable), tableArn(academicsTable)],
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadTenantPool',
      actions: ['cognito-idp:ListGroups', 'cognito-idp:ListUsersInGroup', 'cognito-idp:ListUsers'],
      resources: [props.userPool.userPoolArn],
    }));
    // #1785: tenants with their own pool, from the registry; their pools carry the tenant tag.
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadTenantIdpRegistry',
      actions: ['ssm:GetParametersByPath'],
      resources: [`arn:aws:ssm:${region}:${account}:parameter/edforge/tenant-idp`, `arn:aws:ssm:${region}:${account}:parameter/edforge/tenant-idp/*`],
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadTenantOwnPools',
      actions: ['cognito-idp:ListUsersInGroup', 'cognito-idp:ListUsers'],
      resources: [`arn:aws:cognito-idp:${region}:${account}:userpool/*`],
      conditions: { Null: { 'aws:ResourceTag/edforge:tenantId': 'false' } },
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadPreviousCounts',
      actions: ['cloudwatch:GetMetricData'],
      resources: ['*'],
    }));

    new ScheduledTarget(this, 'Nightly', {
      fn: this.fn,
      schedule: CORE_RECONCILE_SCHEDULE,
      timezone: CORE_RECONCILE_TIMEZONE,
      description: 'CORE-10.B05 nightly IAM reconciliation',
    });
  }
}
