import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import { Construct } from 'constructs';
import { attachSchedule } from '../cdk-patterns/scheduled-target';
import { PLATFORM_TABLE_NAME } from './platform-table';

/** Fixed so analytics-stack can alarm on its errors without a cross-stack export. */
export const PLAN_CLOCK_FUNCTION_NAME = 'edforge-plan-clock';
/** 00:15 in Nepal: the first run of the new day, so a trial ends on its end day. */
export const PLAN_CLOCK_SCHEDULE = 'cron(15 0 * * ? *)';
export const PLAN_CLOCK_TIMEZONE = 'Asia/Kathmandu';
/** Must equal PLAN_CLOCK_EVENT_SOURCE in lambda/plan-clock.ts. */
const PLAN_CLOCK_SOURCE = 'edforge.plan-clock';
/** Same shape the sign-up construct scopes its plan write with: tenant ids are UUIDs. */
export const TENANT_UUID_PATTERN = '????????-????-????-????-????????????';

export interface PlanClockProps {
  readonly eventBusName: string;
  readonly table: cdk.aws_dynamodb.ITable;
  /**
   * The free plan's active-student cap (owner decision #1952), from
   * `CDK_PARAM_FREE_TIER_STUDENT_CAP`. Left unset, no trial ends: the clock
   * logs one info line a day and does not fail (no alarm).
   */
  readonly freeTierActiveStudentCap?: string;
  /** Days before the trial end that `TrialEndingSoon` goes out; the function defaults to 7. */
  readonly trialWarningDays?: string;
  /**
   * Whole rupees per billable student per year on the paid plan (#1952), from
   * `CDK_PARAM_PLAN_PRICE_PER_STUDENT_NPR`. Left unset, no invoice is drafted:
   * ended billing years stay due and the clock logs one info line (no alarm).
   */
  readonly pricePerStudentNpr?: string;
  /** Students a paid school is not charged for (#1952), from `CDK_PARAM_PLAN_FREE_STUDENTS`; the function defaults to 0. */
  readonly planFreeStudents?: string;
}

/**
 * #1958 slice 3c — the daily plan clock: ends trials, warns before they end,
 * and moves overdue plans to read-only, through the platform table's GSI1
 * sweep keys, and drafts yearly invoices for paid schools (#1860). Its rights:
 * query GSI1; query tenant partitions (usage snapshots); update, put and delete
 * tenant-keyed rows (plan, billing, invoice, audit, event outbox) on the
 * platform table; and put its own two event types on the bus.
 */
export class PlanClock extends Construct {
  public readonly fn: lambda.Function;

  constructor(scope: Construct, id: string, props: PlanClockProps) {
    super(scope, id);
    const { region, account } = cdk.Stack.of(this);

    const environment: Record<string, string> = { PLATFORM_TABLE_NAME, EVENT_BUS_NAME: props.eventBusName };
    if (props.freeTierActiveStudentCap) environment.FREE_TIER_ACTIVE_STUDENT_CAP = props.freeTierActiveStudentCap;
    if (props.trialWarningDays) environment.TRIAL_WARNING_DAYS = props.trialWarningDays;
    if (props.pricePerStudentNpr) environment.PLAN_PRICE_PER_STUDENT_NPR = props.pricePerStudentNpr;
    if (props.planFreeStudents) environment.PLAN_FREE_STUDENTS = props.planFreeStudents;

    this.fn = new lambdaNodejs.NodejsFunction(this, 'Fn', {
      functionName: PLAN_CLOCK_FUNCTION_NAME,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/plan-clock.ts'),
      handler: 'handler',
      timeout: cdk.Duration.minutes(5),
      memorySize: 256,
      logRetention: logs.RetentionDays.ONE_MONTH,
      description: '#1958/#1860 — daily plan clock: trial end, trial warning, overdue to read-only, draft yearly invoices.',
      environment,
    });

    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'SweepPlanRows',
      actions: ['dynamodb:Query'],
      resources: [`${props.table.tableArn}/index/GSI1`],
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WritePlanRows',
      actions: ['dynamodb:UpdateItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem'],
      resources: [props.table.tableArn],
      // Plan, audit and outbox rows are keyed by the tenant UUID; SIGNUP#, LOCK#, RATE# and PLATFORM# rows stay out of reach.
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [TENANT_UUID_PATTERN] } },
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadUsageRows',
      // #1860: a paid school's daily snapshots for its invoice; one tenant partition per query, never a scan or an index.
      actions: ['dynamodb:Query'],
      resources: [props.table.tableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [TENANT_UUID_PATTERN] } },
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'PublishPlanEvents',
      actions: ['events:PutEvents'],
      resources: [`arn:aws:events:${region}:${account}:event-bus/${props.eventBusName}`],
      conditions: { StringEquals: { 'events:source': PLAN_CLOCK_SOURCE } },
    }));

    attachSchedule(this, this.fn, {
      schedule: PLAN_CLOCK_SCHEDULE,
      timezone: PLAN_CLOCK_TIMEZONE,
      description: '#1958 daily plan clock',
    });
  }
}
