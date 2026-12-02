/**
 * CoreAppPlaneStack — retains the provisioning-alerts SNS topic for the
 * Lambda-based tenant lifecycle handlers in controlplane-stack with zero
 * legacy SBT CodeBuild script jobs, Step Functions, or KMS keys.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Table, AttributeType } from 'aws-cdk-lib/aws-dynamodb';
import * as sbt from '@cdklabs/sbt-aws';
import { CoreAppPlaneStack } from './core-appplane-stack';

function synth() {
  const app = new cdk.App();
  const env = { account: '111111111111', region: 'us-east-2' };
  const deps = new cdk.Stack(app, 'CoreAppPlaneTestDeps', { env });
  const eventManager = new sbt.EventManager(deps, 'EventManager');
  const stack = new CoreAppPlaneStack(app, 'CoreAppPlaneTest', {
    eventManager,
    eventBusName: eventManager.busName,
    regApiGatewayUrl: 'https://control.example.com/',
    // Unused by the stack body; the real construct needs Docker to synthesize.
    auth: {} as unknown as sbt.CognitoAuth,
    clientAppUrl: 'https://app.example.com',
    accessLogsBucket: new s3.Bucket(deps, 'Logs'),
    tenantMappingTable: new Table(deps, 'Mapping', { partitionKey: { name: 'tenantId', type: AttributeType.STRING } }),
    operatorAlertEmail: 'ops@example.com',
    env,
  });
  return Template.fromStack(stack);
}

describe('CoreAppPlaneStack — Lambda-only lifecycle alert topic', () => {
  it('synthesizes zero KMS keys, CodeBuild projects, state machines, or alarms while keeping the alert topic', () => {
    const t = synth();
    t.resourceCountIs('AWS::KMS::Key', 0);
    t.resourceCountIs('AWS::CodeBuild::Project', 0);
    t.resourceCountIs('AWS::StepFunctions::StateMachine', 0);
    t.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    t.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'edforge-provisioning-alerts' });
    t.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
  });
});
