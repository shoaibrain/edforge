import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ACADEMIC_RECONCILE_FAILED_TENANTS_METRIC,
  ACADEMIC_RECONCILE_INCREASE_METRIC,
  ACADEMIC_RECONCILE_SCHEDULE,
  ACADEMIC_RECONCILE_TIMEZONE,
  ACADEMICS_NAMESPACE,
  AcademicReconcile,
  AcademicReconcileAlarm,
} from './academic-reconcile';

const TABLE_ARN = 'arn:aws:dynamodb:ap-south-1:111111111111:table/edforge-academics-basic';

function synth() {
  const asset = fs.mkdtempSync(path.join(os.tmpdir(), 'acad-reconcile-'));
  fs.writeFileSync(path.join(asset, 'index.js'), 'exports.reconcileHandler = async () => ({});');
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  const userPool = new cognito.UserPool(stack, 'Pool');
  new AcademicReconcile(stack, 'R', { tier: 'BASIC', assetPath: asset, userPool, academicsTableArn: TABLE_ARN, academicsTableName: 'edforge-academics-basic', eventBusName: 'sbt-bus' });
  return { template: Template.fromStack(stack), poolId: stack.getLogicalId(userPool.node.defaultChild as cognito.CfnUserPool) };
}

describe('AcademicReconcile (ACAD-10.B02)', () => {
  const { template, poolId } = synth();

  it('a nightly schedule, 01:45 Asia/Kathmandu, invokes the reconcile entry of the academics bundle', () => {
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: ACADEMIC_RECONCILE_SCHEDULE,
      ScheduleExpressionTimezone: ACADEMIC_RECONCILE_TIMEZONE,
      State: 'ENABLED',
    });
    expect(ACADEMIC_RECONCILE_SCHEDULE).toBe('cron(45 1 * * ? *)');
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-academics-basic-reconcile',
      Handler: 'index.reconcileHandler',
      Environment: { Variables: Match.objectLike({ TABLE_NAME: 'edforge-academics-basic', IDENTITY_TABLE_NAME: 'edforge-identity-basic' }) },
    });
  });

  it('may put exactly the active-student count event on the bus, and the count is off unless switched on', () => {
    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const put = statements.filter((s: any) => s.Action === 'events:PutEvents');
    expect(put).toHaveLength(1);
    expect(JSON.stringify(put[0].Resource)).toMatch(/event-bus\/sbt-bus/);
    expect(put[0].Condition).toEqual({
      StringEquals: { 'events:source': 'edforge.academics-reconcile', 'events:detail-type': 'ActiveStudentsCounted' },
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ EVENT_BUS_NAME: 'sbt-bus', ACTIVE_STUDENT_COUNT_ENABLED: 'false' }) },
    });
  });

  it('its role reads only: query on academics, get on identity, list the pool groups, read metrics', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p: any) => p.Properties.PolicyDocument.Statement.some((s: any) => s.Sid === 'ReadAcademicsTable'));
    expect(policies).toHaveLength(1);
    const statements = (policies[0] as any).Properties.PolicyDocument.Statement;
    expect(statements.flatMap((s: any) => [].concat(s.Action)).sort()).toEqual([
      'cloudwatch:GetMetricData', 'cognito-idp:ListGroups', 'dynamodb:GetItem', 'dynamodb:Query', 'events:PutEvents', 'ssm:GetParametersByPath',
    ]);
    expect(JSON.stringify(statements.find((s: any) => s.Sid === 'ReadTenantIdpRegistry').Resource)).toMatch(/parameter\/edforge\/tenant-idp\/\*/);
    expect(statements.find((s: any) => s.Sid === 'ReadAcademicsTable').Resource).toBe(TABLE_ARN);
    expect(JSON.stringify(statements.find((s: any) => s.Sid === 'ReadTenantMetadata').Resource)).toMatch(/table\/edforge-identity-basic/);
    expect(statements.find((s: any) => s.Sid === 'ListTenantGroups').Resource).toEqual({ 'Fn::GetAtt': [poolId, 'Arn'] });
    const allActions = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement.flatMap((s: any) => [].concat(s.Action)));
    expect(allActions.filter((a: string) => /^(dynamodb:(Put|Update|Delete|BatchWrite|Transact)|sts:)/.test(a))).toEqual([]);
  });

  it('the opt-in alarm fires on an increase, a failed tenant, a function error, or a night with no run', () => {
    const asset = fs.mkdtempSync(path.join(os.tmpdir(), 'acad-reconcile-alarm-'));
    fs.writeFileSync(path.join(asset, 'index.js'), 'exports.reconcileHandler = async () => ({});');
    const stack = new cdk.Stack(new cdk.App(), 'A', { env: { account: '111111111111', region: 'ap-south-1' } });
    const r = new AcademicReconcile(stack, 'R', { tier: 'BASIC', assetPath: asset, userPool: new cognito.UserPool(stack, 'Pool'), academicsTableArn: TABLE_ARN, academicsTableName: 'edforge-academics-basic' });
    new AcademicReconcileAlarm(stack, 'Alarm', { tier: 'BASIC', fn: r.service.fn });
    type AlarmMetric = { Id: string; Expression?: string; MetricStat?: { Metric: Record<string, unknown> } };
    const alarms = Object.values(Template.fromStack(stack).findResources('AWS::CloudWatch::Alarm')) as Array<{ Properties: { Metrics: AlarmMetric[] } & Record<string, unknown> }>;
    expect(alarms).toHaveLength(1);
    const props = alarms[0].Properties;
    expect(props).toMatchObject({ AlarmName: 'edforge-academic-reconcile-basic', Threshold: 0, ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'breaching' });
    const byId = Object.fromEntries(props.Metrics.map((m) => [m.Id, m]));
    expect(props.Metrics.find((m) => m.Expression)?.Expression).toBe('MAX([FILL(increased, 1), FILL(failed, 0), FILL(errors, 0)])');
    expect(byId.increased.MetricStat?.Metric).toMatchObject({ Namespace: ACADEMICS_NAMESPACE, MetricName: ACADEMIC_RECONCILE_INCREASE_METRIC });
    expect(byId.failed.MetricStat?.Metric).toMatchObject({ Namespace: ACADEMICS_NAMESPACE, MetricName: ACADEMIC_RECONCILE_FAILED_TENANTS_METRIC });
    expect(byId.errors.MetricStat?.Metric).toMatchObject({ Namespace: 'AWS/Lambda', MetricName: 'Errors' });
  });

  it('the tenant stack creates it once, and the alarm only behind CDK_PARAM_ACAD_RECONCILE_ALARM', () => {
    const src = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    expect(src.match(/new AcademicReconcile\(this, "AcademicReconcile"/g)).toHaveLength(1);
    expect(src).toMatch(/CDK_PARAM_ACAD_RECONCILE_ALARM === "true"\) \{\s*new AcademicReconcileAlarm/);
  });

  it('the metric names match the ones the reconcile entry emits', () => {
    const handler = fs.readFileSync(path.join(__dirname, '../../application/microservices/academics/src/reconcile/reconcile-handler.ts'), 'utf8');
    expect(handler).toContain(`NAMESPACE = '${ACADEMICS_NAMESPACE}'`);
    expect(handler).toContain(`INCREASED_METRIC = '${ACADEMIC_RECONCILE_INCREASE_METRIC}'`);
    expect(handler).toContain(`FAILED_TENANTS_METRIC = '${ACADEMIC_RECONCILE_FAILED_TENANTS_METRIC}'`);
  });
});
