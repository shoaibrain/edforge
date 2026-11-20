import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as cognito from 'aws-cdk-lib/aws-cognito';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { ScheduledTarget } from '../cdk-patterns/scheduled-target';
import { LambdaService } from './lambda-service';

/** 01:45 Asia/Kathmandu: after the Platform Core reconciliation (01:15), overnight. */
export const ACADEMIC_RECONCILE_SCHEDULE = 'cron(45 1 * * ? *)';
export const ACADEMIC_RECONCILE_TIMEZONE = 'Asia/Kathmandu';
/** The EMF names the reconcile entry emits (academics reconcile/reconcile-handler.ts); CDK cannot import them. */
export const ACADEMICS_NAMESPACE = 'EdForge/Academics';
export const ACADEMIC_RECONCILE_INCREASE_METRIC = 'AcademicReconcileIncreasedChecks';

export interface AcademicReconcileProps {
  readonly tier: string;
  /** The academics bundle (scripts/build-lambda.sh academics); the entry is `index.reconcileHandler`. */
  readonly assetPath: string;
  readonly userPool: cognito.IUserPool;
  readonly academicsTableArn: string;
  readonly academicsTableName: string;
}

/**
 * ACAD-10.B02 (#1267) — the nightly, read-only academic reconciliation over
 * every tenant, publishing per-check counts. Read-only by construction: its
 * role can query and get the academics table, get the identity table's tenant
 * METADATA rows, list the tenant pool's groups, and read metrics; nothing
 * else (no ABAC role, no write action).
 */
export class AcademicReconcile extends Construct {
  public readonly service: LambdaService;

  constructor(scope: Construct, id: string, props: AcademicReconcileProps) {
    super(scope, id);
    const { region, account } = cdk.Stack.of(this);
    const identityTable = `edforge-identity-${props.tier.toLowerCase()}`;

    this.service = new LambdaService(this, 'Service', {
      serviceName: 'academics',
      tier: props.tier,
      assetPath: props.assetPath,
      environment: { TABLE_NAME: props.academicsTableName, IDENTITY_TABLE_NAME: identityTable, USER_POOL_ID: props.userPool.userPoolId },
      handler: 'index.reconcileHandler',
      nameSuffix: 'reconcile',
      memorySize: 1024,
      timeout: cdk.Duration.minutes(15),
      description: `ACAD-10.B02: nightly read-only academic reconciliation publishing per-check counts to ${ACADEMICS_NAMESPACE}, ${props.tier} tier`,
    });
    const role = this.service.role;
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadAcademicsTable',
      actions: ['dynamodb:Query', 'dynamodb:GetItem'],
      resources: [props.academicsTableArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadTenantMetadata',
      actions: ['dynamodb:GetItem'],
      resources: [`arn:aws:dynamodb:${region}:${account}:table/${identityTable}`],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ListTenantGroups',
      actions: ['cognito-idp:ListGroups'],
      resources: [props.userPool.userPoolArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadPreviousCounts',
      actions: ['cloudwatch:GetMetricData'],
      resources: ['*'],
    }));

    new ScheduledTarget(this, 'Nightly', {
      fn: this.service.fn,
      schedule: ACADEMIC_RECONCILE_SCHEDULE,
      timezone: ACADEMIC_RECONCILE_TIMEZONE,
      description: 'ACAD-10.B02 nightly academic reconciliation',
    });
  }
}

export interface AcademicReconcileAlarmProps {
  readonly tier: string;
  readonly operatorTopicArn?: string;
}

/** Created only with CDK_PARAM_ACAD_RECONCILE_ALARM=true: one alarm slot, and the account's alarm budget is full. */
export class AcademicReconcileAlarm extends Construct {
  public readonly alarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: AcademicReconcileAlarmProps) {
    super(scope, id);
    this.alarm = new cloudwatch.Alarm(this, 'Alarm', {
      alarmName: `edforge-academic-reconcile-${props.tier.toLowerCase()}`,
      alarmDescription:
        'Academics Core: the nightly academic reconciliation (edforge-academics-<tier>-reconcile) found more drift than the night before ' +
        'in at least one check. Read AcademicReconcileFindings by Check in EdForge/Academics; repairs are owner-approved (ACAD-10.B03).',
      metric: new cloudwatch.Metric({
        namespace: ACADEMICS_NAMESPACE,
        metricName: ACADEMIC_RECONCILE_INCREASE_METRIC,
        statistic: 'Maximum',
        period: cdk.Duration.days(1),
      }),
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    if (props.operatorTopicArn) {
      this.alarm.addAlarmAction(new cwActions.SnsAction(sns.Topic.fromTopicArn(this, 'OperatorTopic', props.operatorTopicArn)));
    }
  }
}
