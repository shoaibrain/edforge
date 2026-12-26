import { readFileSync } from 'fs';
import { join } from 'path';
import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { TenantTemplateStack } from './tenant-template-stack';

describe('TenantTemplateStack.routeStaffLeaveDecided', () => {
  it('matches only identity StaffLeaveDecided and targets the academics worker with a DLQ', () => {
    const stack = new Stack(new App(), 'StaffLeaveHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const fn = new lambda.Function(stack, 'AcademicsWorker', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.workerHandler', code: lambda.Code.fromInline('exports.workerHandler = async () => ({})') });
    TenantTemplateStack.routeStaffLeaveDecided(stack, 'sbt-bus', fn, 'BASIC', new sqs.Queue(stack, 'Dlq'));
    Template.fromStack(stack).hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { source: ['edforge.identity-service'], 'detail-type': ['StaffLeaveDecided'] },
      Targets: [Match.objectLike({ DeadLetterConfig: Match.anyValue() })],
    });
  });

  it('is wired into the academics worker', () => {
    const source = readFileSync(join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    expect(source).toMatch(/^\s*TenantTemplateStack\.routeStaffLeaveDecided\(this, props\.eventBusName, worker\.fn,/m);
  });
});
