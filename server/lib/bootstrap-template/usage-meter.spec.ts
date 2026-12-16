import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PlatformTable } from './platform-table';
import { UsageMeter } from './usage-meter';
import { ACTIVE_STUDENTS_DETAIL_TYPE as PRODUCER_TYPE, ACTIVE_STUDENTS_EVENT_SOURCE as PRODUCER_SOURCE } from '../tenant-template/academic-reconcile';

function synth() {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  const platform = new PlatformTable(stack, 'P');
  new UsageMeter(stack, 'U', { eventBusName: 'sbt-bus', table: platform.table });
  return Template.fromStack(stack);
}

describe('UsageMeter', () => {
  const template = synth();

  it('the rule matches exactly the producer source and detail-type', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { source: [PRODUCER_SOURCE], 'detail-type': [PRODUCER_TYPE] },
    });
  });

  it('events that fail after their retries land in a DLQ', () => {
    template.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'edforge-usage-meter-dlq' });
    template.hasResourceProperties('AWS::Events::Rule', {
      Targets: [Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 2 }, DeadLetterConfig: Match.objectLike({ Arn: Match.anyValue() }) })],
    });
  });

  it('its function can only put items on the platform table', () => {
    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .filter((s: any) => s.Sid === 'WriteUsageRows');
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe('dynamodb:PutItem');
    expect(JSON.stringify(statements[0].Resource)).toMatch(/Table/);
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-usage-meter',
      Environment: { Variables: { PLATFORM_TABLE_NAME: 'edforge-platform-basic' } },
    });
  });
});
