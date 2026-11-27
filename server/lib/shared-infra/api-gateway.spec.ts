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
    apiKeyBasicTier: { apiKeyId: 'basic-key-id', value: 'basic-key' },
    apiKeyAdvancedTier: { apiKeyId: 'advanced-key-id', value: 'advanced-key' },
    apiKeyPremiumTier: { apiKeyId: 'premium-key-id', value: 'premium-key' },
    ...(issuerCheck ? { issuerCheck } : {}),
  });
  return { construct, template: Template.fromStack(stack) };
}

describe('ApiGateway construct — shared tenant authorizer only (C6.3)', () => {
  const { construct, template } = synth();

  it('creates no REST API, stage, deployment or usage plan', () => {
    template.resourceCountIs('AWS::ApiGateway::RestApi', 0);
    template.resourceCountIs('AWS::ApiGateway::Stage', 0);
    template.resourceCountIs('AWS::ApiGateway::Deployment', 0);
    template.resourceCountIs('AWS::ApiGateway::UsagePlan', 0);
  });

  it('runs the authorizer on python3.12 with tracing, the three tier keys and the CORS origins in its environment', () => {
    template.hasResourceProperties('AWS::Lambda::Function', Match.objectLike({
      Runtime: 'python3.12',
      TracingConfig: { Mode: 'Active' },
      Environment: {
        Variables: Match.objectLike({
          CORS_ALLOWED_ORIGINS: 'https://test.edforge.app',
          BASIC_TIER_API_KEY: 'basic-key',
          ADVANCED_TIER_API_KEY: 'advanced-key',
          PREMIUM_TIER_API_KEY: 'premium-key',
          AUTHORIZER_ACCESS_ROLE: Match.anyValue(),
        }),
      },
    }));
    expect(construct.authorizerFunction).toBeDefined();
  });

  it('gives the authorizer a tenant-scoped access role it alone may assume', () => {
    template.hasResourceProperties('AWS::IAM::Role', Match.objectLike({
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'sts:AssumeRole', Principal: { AWS: Match.anyValue() } }),
        ]),
      }),
    }));
    expect(construct.tenantScopedAccessRole).toBeDefined();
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

  it('lets the authorizer read only the three tier API keys (GetApiKey)', () => {
    const statements = Object.values(template.findResources('AWS::IAM::Role'))
      .flatMap((r) => Object.values(r.Properties.Policies ?? []))
      .flatMap((p: any) => p.PolicyDocument.Statement);
    const apigw = statements.filter((s: any) => JSON.stringify(s.Action).includes('apigateway:'));
    expect(apigw).toHaveLength(1);
    expect(apigw[0].Action).toBe('apigateway:GET');
    expect(apigw[0].Resource).toEqual([
      'arn:aws:apigateway:ap-south-1::/apikeys/basic-key-id',
      'arn:aws:apigateway:ap-south-1::/apikeys/advanced-key-id',
      'arn:aws:apigateway:ap-south-1::/apikeys/premium-key-id',
    ]);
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
