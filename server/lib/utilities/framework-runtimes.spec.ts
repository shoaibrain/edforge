import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cr from 'aws-cdk-lib/custom-resources';

// The CDK framework helper functions (LogRetention, AwsCustomResource, the
// Provider framework, autoDeleteObjects, VpcRestrictDefaultSG) take their
// runtime from aws-cdk-lib, not from our code. Sprint 8 Finding D found nine
// of them on nodejs20.x until the library moved (D8.4); this fails if a
// library pin ever drops them back onto a deprecated runtime.
const DEPRECATED_RUNTIME = /^(nodejs(1\d|20)\.x|python3\.([0-9]|1[01]))$/;

describe('CDK framework helper runtimes (Sprint 8 Finding D)', () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'FrameworkRuntimes');

  const fn = new lambda.Function(stack, 'Fn', {
    runtime: lambda.Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    logRetention: logs.RetentionDays.ONE_MONTH,
  });

  new cr.AwsCustomResource(stack, 'Sdk', {
    onCreate: { service: 'SSM', action: 'getParameter', parameters: { Name: 'x' }, physicalResourceId: cr.PhysicalResourceId.of('x') },
    policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE }),
    installLatestAwsSdk: true,
  });

  new cr.Provider(stack, 'Provider', { onEventHandler: fn, logRetention: logs.RetentionDays.ONE_MONTH });

  new s3.Bucket(stack, 'Bucket', { autoDeleteObjects: true, removalPolicy: cdk.RemovalPolicy.DESTROY });

  new ec2.Vpc(stack, 'Vpc', { maxAzs: 1, natGateways: 0, restrictDefaultSecurityGroup: true });

  const runtimes = Object.entries(Template.fromStack(stack).findResources('AWS::Lambda::Function')).map(
    ([id, r]) => [id, (r as { Properties?: { Runtime?: string } }).Properties?.Runtime ?? ''] as const,
  );

  it('synthesizes every helper the app uses', () => {
    // Our own function, LogRetention, AwsCustomResource, the Provider framework,
    // autoDeleteObjects and VpcRestrictDefaultSG.
    expect(runtimes.length).toBeGreaterThanOrEqual(6);
  });

  it('puts no Lambda function on a deprecated runtime', () => {
    expect(runtimes.filter(([, runtime]) => DEPRECATED_RUNTIME.test(runtime))).toEqual([]);
    expect(runtimes.every(([, runtime]) => runtime !== '')).toBe(true);
  });
});
