/**
 * The `ApiGateway` construct holds only the shared tenant authorizer since
 * cost-redesign C6.3 (API-A, its access log, validator and usage plans are
 * gone; API-B in `api-gateway-lambda.ts` references the function). The
 * construct id and the function's construct path are unchanged so the
 * deployed authorizer keeps its logical id and physical name.
 */
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { PythonLayerVersion } from '@aws-cdk/aws-lambda-python-alpha';
import * as path from 'path';
import { ApiGateway } from './api-gateway';

function synth(issuerCheck?: 'warn' | 'enforce') {
  // An empty bundling-stacks list makes CDK stage placeholder assets for the
  // Python function and layer instead of invoking Docker.
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new cdk.Stack(app, 'ApiGatewayTestStack', {
    env: { account: '111111111111', region: 'ap-south-1' },
  });
  const lambdaLayers = new PythonLayerVersion(stack, 'TestLayers', {
    entry: path.join(__dirname, './layers'),
    compatibleRuntimes: [lambda.Runtime.PYTHON_3_12],
  });
  const construct = new ApiGateway(stack, 'TenantApiGateway', {
    lambdaEcsSaaSLayers: lambdaLayers,
    corsAllowedOrigins: 'https://test.edforge.app',
    ...(issuerCheck ? { issuerCheck } : {}),
  });
  return { construct, template: Template.fromStack(stack) };
}

describe('ApiGateway construct — shared tenant authorizer only (C6.3 / Wave 2A)', () => {
  const { construct, template } = synth();

  it('creates no REST API, stage, deployment, API key or usage plan', () => {
    template.resourceCountIs('AWS::ApiGateway::RestApi', 0);
    template.resourceCountIs('AWS::ApiGateway::Stage', 0);
    template.resourceCountIs('AWS::ApiGateway::Deployment', 0);
    template.resourceCountIs('AWS::ApiGateway::ApiKey', 0);
    template.resourceCountIs('AWS::ApiGateway::UsagePlan', 0);
  });

  it('runs the authorizer on python3.12 with tracing, CORS origins, unset FunctionName (R41.A), and zero dead tier API key env vars', () => {
    template.hasResourceProperties('AWS::Lambda::Function', Match.objectLike({
      FunctionName: Match.absent(),
      Runtime: 'python3.12',
      TracingConfig: { Mode: 'Active' },
      Environment: {
        Variables: {
          IDP_DETAILS: Match.anyValue(),
          CORS_ALLOWED_ORIGINS: 'https://test.edforge.app',
        },
      },
    }));
    const fn = Object.values(template.findResources('AWS::Lambda::Function'))
      .map((r) => r.Properties)
      .find((p) => p.Environment?.Variables?.IDP_DETAILS);
    expect(fn.Environment.Variables.BASIC_TIER_API_KEY).toBeUndefined();
    expect(fn.Environment.Variables.ADVANCED_TIER_API_KEY).toBeUndefined();
    expect(fn.Environment.Variables.PREMIUM_TIER_API_KEY).toBeUndefined();
    expect(construct.authorizerFunction).toBeDefined();
  });

  it('mints no AWS credentials in the authorizer: no role for it to assume, no role ARN in its environment', () => {
    const roles = Object.values(template.findResources('AWS::IAM::Role')) as Array<{ Properties: { AssumeRolePolicyDocument: unknown } }>;
    expect(roles.filter((r) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('"AWS"'))).toHaveLength(0);
    const fn = (Object.values(template.findResources('AWS::Lambda::Function')) as Array<{ Properties: Record<string, any> }>)
      .map((r) => r.Properties)
      .find((p) => p.Environment?.Variables?.IDP_DETAILS);
    expect(fn.Environment.Variables.AUTHORIZER_ACCESS_ROLE).toBeUndefined();
  });

  it('keeps 30-day retention on the authorizer log group and nothing else to retain', () => {
    template.resourceCountIs('Custom::LogRetention', 1);
    template.hasResourceProperties('Custom::LogRetention', { RetentionInDays: 30 });
  });

  it('tells the authorizer where the trusted pools are published, in warn mode by default (FIN-H.3)', () => {
    const fn = Object.values(template.findResources('AWS::Lambda::Function'))
      .map((r) => r.Properties)
      .find((p) => p.Environment?.Variables?.IDP_DETAILS);
    expect(JSON.parse(fn.Environment.Variables.IDP_DETAILS)).toEqual({
      name: 'Cognito',
      trustedIdpParameterPath: '/edforge/tenant-idp/',
      issuerCheck: 'warn',
    });
  });

  it('gives the authorizer an explicit 10 s timeout', () => {
    const fn = Object.values(template.findResources('AWS::Lambda::Function'))
      .map((r) => r.Properties)
      .find((p) => p.Environment?.Variables?.IDP_DETAILS);
    expect(fn.Timeout).toBe(10);
  });

  it('gives the authorizer 512 MB, so a cold check gets enough CPU', () => {
    const fn = Object.values(template.findResources('AWS::Lambda::Function'))
      .map((r) => r.Properties)
      .find((p) => p.Environment?.Variables?.IDP_DETAILS);
    expect(fn.MemorySize).toBe(512);
  });

  it('grants no dead apigateway:* or execute-api:* IAM actions to the authorizer (Sprint 8 Finding E)', () => {
    const statements = Object.values(template.findResources('AWS::IAM::Role'))
      .flatMap((r) => Object.values(r.Properties.Policies ?? []))
      .flatMap((p: any) => p.PolicyDocument.Statement);
    const apigw = statements.filter((s: any) => JSON.stringify(s.Action).includes('apigateway:'));
    expect(apigw).toHaveLength(0);
    expect(JSON.stringify(statements)).not.toContain('execute-api');
  });

  it('lets the authorizer read only the trusted IdP path from SSM', () => {
    const statements = Object.values(template.findResources('AWS::IAM::Role'))
      .flatMap((r) => Object.values(r.Properties.Policies ?? []))
      .flatMap((p: any) => p.PolicyDocument.Statement);
    const ssm = statements.filter((s: any) => JSON.stringify(s.Action).includes('ssm:'));
    expect(ssm).toHaveLength(1);
    expect(ssm[0].Action).toBe('ssm:GetParametersByPath');
    expect(ssm[0].Resource).toEqual([
      'arn:aws:ssm:ap-south-1:111111111111:parameter/edforge/tenant-idp',
      'arn:aws:ssm:ap-south-1:111111111111:parameter/edforge/tenant-idp/*',
    ]);
  });
});

describe('ApiGateway construct — issuer check mode', () => {
  it('passes enforce through when asked', () => {
    const { template } = synth('enforce');
    const fn = Object.values(template.findResources('AWS::Lambda::Function'))
      .map((r) => r.Properties)
      .find((p) => p.Environment?.Variables?.IDP_DETAILS);
    expect(JSON.parse(fn.Environment.Variables.IDP_DETAILS).issuerCheck).toBe('enforce');
  });
});
