import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { PlatformTable } from './platform-table';
import { PlanClock, PLAN_CLOCK_FUNCTION_NAME } from './plan-clock';
import { PLAN_CLOCK_EVENT_SOURCE } from './lambda/plan-clock';

function synth(props: { cap?: string; price?: string; free?: string } = {}) {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  const platform = new PlatformTable(stack, 'P');
  new PlanClock(stack, 'C', { eventBusName: 'sbt-bus', table: platform.table, freeTierActiveStudentCap: props.cap, pricePerStudentNpr: props.price, planFreeStudents: props.free });
  return Template.fromStack(stack);
}

const statement = (t: Template, sid: string) =>
  Object.values(t.findResources('AWS::IAM::Policy'))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => s.Sid === sid);

describe('PlanClock', () => {
  const t = synth({ cap: '50' });

  it('runs daily at 00:15 in Nepal', () => {
    t.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'cron(15 0 * * ? *)',
      ScheduleExpressionTimezone: 'Asia/Kathmandu',
      State: 'ENABLED',
    });
  });

  it('has the fixed name the control-plane errors alarm watches, and the configured cap', () => {
    expect(PLAN_CLOCK_FUNCTION_NAME).toBe('edforge-plan-clock');
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-plan-clock',
      Environment: { Variables: { PLATFORM_TABLE_NAME: 'edforge-platform-basic', EVENT_BUS_NAME: 'sbt-bus', FREE_TIER_ACTIVE_STUDENT_CAP: '50' } },
    });
  });

  it('leaves the cap out when it is not configured (the function then ends no trial)', () => {
    const fn = Object.values(synth().findResources('AWS::Lambda::Function')).find((r: any) => r.Properties.FunctionName === 'edforge-plan-clock') as any;
    expect(fn.Properties.Environment.Variables.FREE_TIER_ACTIVE_STUDENT_CAP).toBeUndefined();
  });

  it('passes the invoice price and free students through, and leaves them out when unset', () => {
    const fnOf = (tpl: Template) => Object.values(tpl.findResources('AWS::Lambda::Function')).find((r: any) => r.Properties.FunctionName === 'edforge-plan-clock') as any;
    const priced = fnOf(synth({ price: '150', free: '50' })).Properties.Environment.Variables;
    expect(priced).toMatchObject({ PLAN_PRICE_PER_STUDENT_NPR: '150', PLAN_FREE_STUDENTS: '50' });
    const unpriced = fnOf(synth()).Properties.Environment.Variables;
    expect(unpriced.PLAN_PRICE_PER_STUDENT_NPR).toBeUndefined();
    expect(unpriced.PLAN_FREE_STUDENTS).toBeUndefined();
  });

  it('reads usage snapshots only inside tenant partitions of the table, never through another index', () => {
    const read = statement(t, 'ReadUsageRows');
    expect(read).toHaveLength(1);
    expect(read[0].Action).toBe('dynamodb:Query');
    expect(JSON.stringify(read[0].Resource)).not.toContain('index');
    expect(read[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['????????-????-????-????-????????????'] } });
  });

  it('sweeps through GSI1 only, writes only update, put and delete, and put only its own event source', () => {
    const sweep = statement(t, 'SweepPlanRows');
    expect(sweep).toHaveLength(1);
    expect(sweep[0].Action).toBe('dynamodb:Query');
    expect(JSON.stringify(sweep[0].Resource)).toContain('/index/GSI1');

    const write = statement(t, 'WritePlanRows');
    expect(write).toHaveLength(1);
    expect(write[0].Action).toEqual(['dynamodb:UpdateItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem']);
    expect(JSON.stringify(write[0].Resource)).not.toContain('index');
    expect(write[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['????????-????-????-????-????????????'] } });

    const publish = statement(t, 'PublishPlanEvents');
    expect(publish).toHaveLength(1);
    expect(publish[0].Condition).toEqual({ StringEquals: { 'events:source': PLAN_CLOCK_EVENT_SOURCE } });

    const all = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    expect(all.some((s: any) => [].concat(s.Action).some((a: string) => a === 'dynamodb:*' || a === 'dynamodb:Scan'))).toBe(false);
  });
});
