import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { LambdaService, serviceLogRetention, withoutReservedLambdaEnv } from './lambda-service';

/**
 * C1.6 — one Lambda function per service, sized for a CPU-bound Nest
 * bootstrap, outside the VPC, with the logs grant the ECS execution role
 * used to carry.
 */
function synth(serviceName = 'identity') {
  const asset = fs.mkdtempSync(path.join(os.tmpdir(), 'edforge-lambda-asset-'));
  fs.writeFileSync(path.join(asset, 'index.js'), 'exports.handler = async () => ({ statusCode: 200 });');
  const app = new App();
  const stack = new Stack(app, 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  const svc = new LambdaService(stack, `${serviceName}-Lambda`, {
    serviceName,
    tier: 'basic',
    assetPath: asset,
    environment: { TABLE_NAME: 'edforge-identity-basic', IAM_ROLE_ARN: 'arn:aws:iam::111111111111:role/abac' },
  });
  return { t: Template.fromStack(stack), svc };
}

describe('LambdaService (C1.6)', () => {
  it('creates a nodejs22 function at 1,769 MB / 29 s, outside any VPC, with the runtime flag set', () => {
    const { t, svc } = synth();
    expect(svc.functionName).toBe('edforge-identity-basic-api');
    // (the LogRetention custom-resource provider is a second function in the template)
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-identity-basic-api',
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
      MemorySize: 1769,
      Timeout: 29,
      Architectures: ['x86_64'],
      Environment: {
        Variables: Match.objectLike({
          EDFORGE_RUNTIME: 'lambda',
          PDF_FONT_DIR: '/var/task/fonts',
          NODE_ENV: 'production',
          TABLE_NAME: 'edforge-identity-basic',
          IAM_ROLE_ARN: 'arn:aws:iam::111111111111:role/abac',
        }),
      },
    });
    const fn = Object.values(t.findResources('AWS::Lambda::Function', { Properties: { FunctionName: 'edforge-identity-basic-api' } }))[0] as { Properties: Record<string, unknown> };
    expect(fn).toBeDefined();
    expect(fn.Properties.VpcConfig).toBeUndefined();
  });

  it('gives the role the Lambda basic execution policy (CloudWatch Logs) — the grant a custom role does not get by default', () => {
    const { t } = synth();
    t.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }),
        ]),
      }),
      ManagedPolicyArns: Match.arrayWith([
        Match.objectLike({
          'Fn::Join': Match.arrayWith([
            Match.arrayWith([Match.stringLikeRegexp('service-role/AWSLambdaBasicExecutionRole')]),
          ]),
        }),
      ]),
    });
  });

  it('drops Lambda-reserved keys (the ECS default environment carries AWS_REGION) and keeps the rest', () => {
    expect(withoutReservedLambdaEnv({ AWS_REGION: 'ap-south-1', AWS_DEFAULT_REGION: 'x', _HANDLER: 'h', COGNITO_REGION: 'ap-south-1', TABLE_NAME: 't' }))
      .toEqual({ COGNITO_REGION: 'ap-south-1', TABLE_NAME: 't' });
    const asset = fs.mkdtempSync(path.join(os.tmpdir(), 'edforge-lambda-asset-'));
    fs.writeFileSync(path.join(asset, 'index.js'), 'exports.handler = async () => ({ statusCode: 200 });');
    const app = new App();
    const stack = new Stack(app, 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
    new LambdaService(stack, 'identity-Lambda', {
      serviceName: 'identity', tier: 'basic', assetPath: asset,
      environment: { AWS_REGION: 'ap-south-1', COGNITO_USER_POOL_ID: 'ap-south-1_POOL', TABLE_NAME: 'edforge-identity-basic' },
    });
    const t = Template.fromStack(stack);
    const fn = Object.values(t.findResources('AWS::Lambda::Function', { Properties: { FunctionName: 'edforge-identity-basic-api' } }))[0] as { Properties: { Environment: { Variables: Record<string, string> } } };
    expect(fn.Properties.Environment.Variables.AWS_REGION).toBeUndefined();
    expect(fn.Properties.Environment.Variables.COGNITO_USER_POOL_ID).toBe('ap-south-1_POOL');
    expect(fn.Properties.Environment.Variables.EDFORGE_RUNTIME).toBe('lambda');
    expect(fn.Properties.Environment.Variables.NODE_ENV).toBe('production');
  });

  it("pins NODE_ENV=production over a passed-in value — StructuredLogger's isDevelopment switch must not be settable from service-info.json", () => {
    const asset = fs.mkdtempSync(path.join(os.tmpdir(), 'edforge-lambda-asset-'));
    fs.writeFileSync(path.join(asset, 'index.js'), 'exports.handler = async () => ({ statusCode: 200 });');
    const app = new App();
    const stack = new Stack(app, 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
    new LambdaService(stack, 'identity-Lambda', {
      serviceName: 'identity', tier: 'basic', assetPath: asset,
      environment: { NODE_ENV: 'development', TABLE_NAME: 'edforge-identity-basic' },
    });
    const t = Template.fromStack(stack);
    const fn = Object.values(t.findResources('AWS::Lambda::Function', { Properties: { FunctionName: 'edforge-identity-basic-api' } }))[0] as { Properties: { Environment: { Variables: Record<string, string> } } };
    expect(fn.Properties.Environment.Variables.NODE_ENV).toBe('production');
  });

  it('sets 30-day log retention on the function log group', () => {
    const { t } = synth();
    t.hasResourceProperties('Custom::LogRetention', { RetentionInDays: 30 });
  });
});

describe('LambdaService log retention (FIN-4.11, D-12)', () => {
  function synthWith(serviceName: string, logRetention?: RetentionDays) {
    const asset = fs.mkdtempSync(path.join(os.tmpdir(), 'edforge-lambda-asset-'));
    fs.writeFileSync(path.join(asset, 'index.js'), 'exports.handler = async () => ({ statusCode: 200 });');
    const stack = new Stack(new App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
    new LambdaService(stack, `${serviceName}-Lambda`, { serviceName, tier: 'basic', assetPath: asset, environment: {}, logRetention });
    return Template.fromStack(stack);
  }

  it('finance keeps 7 years; identity and academics stay at one month', () => {
    expect(serviceLogRetention('finance')).toBe(RetentionDays.SEVEN_YEARS);
    expect(serviceLogRetention('identity')).toBe(RetentionDays.ONE_MONTH);
    expect(serviceLogRetention('academics')).toBe(RetentionDays.ONE_MONTH);
    synthWith('finance', serviceLogRetention('finance')).hasResourceProperties('Custom::LogRetention', { RetentionInDays: 2557 });
  });
});
