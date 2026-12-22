import * as fs from 'fs';
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { ApiGatewayLambda } from './api-gateway-lambda';
import { SharedInfraStack } from './shared-infra-stack';
import { stageVariableFunctionNames } from '../utilities/function-names';

/**
 * C2.4 / Wave 2A — API-B is the asset-backed SpecRestApi from the generated
 * spec, with five stage variables, the shared authorizer referenced (not
 * re-created), compression, binary media types, and zero dead API keys or
 * usage plans (Sprint 8 Finding E).
 */
function synth() {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new cdk.Stack(app, 'ApiBTestStack', { env: { account: '111111111111', region: 'ap-south-1' } });
  const authorizer = new lambda.Function(stack, 'Authorizer', {
    runtime: lambda.Runtime.PYTHON_3_12, handler: 'index.handler', code: lambda.Code.fromInline('def handler(e, c): pass'),
  });
  const api = new ApiGatewayLambda(stack, 'ApiB', {
    stageName: 'prod', corsAllowedOrigins: 'https://app.example.test,https://preview.example.test',
    authorizerFunction: authorizer, functionNames: stageVariableFunctionNames('basic'),
  });
  return { template: Template.fromStack(stack), api };
}

describe('ApiGatewayLambda (C2.4 / Wave 2A)', () => {
  const { template, api } = synth();

  it('is one asset-backed RestApi named TenantAPILambda with compression and no AUTHORIZER ApiKeySourceType', () => {
    template.resourceCountIs('AWS::ApiGateway::RestApi', 1);
    template.hasResourceProperties('AWS::ApiGateway::RestApi', Match.objectLike({
      Name: 'TenantAPILambda',
      BodyS3Location: Match.objectLike({ Bucket: Match.anyValue(), Key: Match.anyValue() }),
      MinimumCompressionSize: 1024,
      ApiKeySourceType: Match.absent(),
    }));
    const [props] = Object.values(template.findResources('AWS::ApiGateway::RestApi')).map((r) => r.Properties);
    expect(props.Body).toBeUndefined();
  });

  it('carries exactly five stage variables: the authorizer name plus one literal name per function', () => {
    const [stage] = Object.values(template.findResources('AWS::ApiGateway::Stage')).map((r) => r.Properties);
    expect(stage.StageName).toBe('prod');
    expect(Object.keys(stage.Variables).sort()).toEqual(['academicsFn', 'analyticsFn', 'authorizerFn', 'financeFn', 'identityFn']);
    expect(stage.Variables.identityFn).toBe('edforge-identity-basic-api');
    expect(stage.Variables.academicsFn).toBe('edforge-academics-basic-api');
    expect(stage.Variables.financeFn).toBe('edforge-finance-basic-api');
    expect(stage.Variables.analyticsFn).toBe('edforge-analytics-api');
    expect(typeof stage.Variables.authorizerFn).toBe('object');
  });

  it('references the existing authorizer function (no new function) and grants it invoke from this API only', () => {
    template.resourceCountIs('AWS::Lambda::Function', 2); // the fake authorizer + the LogRetention provider
    template.hasResourceProperties('AWS::Lambda::Permission', Match.objectLike({
      Action: 'lambda:InvokeFunction',
      Principal: 'apigateway.amazonaws.com',
      SourceArn: Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([Match.stringLikeRegexp('^arn:aws:execute-api:ap-south-1:111111111111:'), '/authorizers/*'])]) }),
    }));
  });

  it('emits zero dead UsagePlans, UsagePlanKeys, or ApiKeys (Sprint 8 Finding E)', () => {
    template.resourceCountIs('AWS::ApiGateway::UsagePlan', 0);
    template.resourceCountIs('AWS::ApiGateway::UsagePlanKey', 0);
    template.resourceCountIs('AWS::ApiGateway::ApiKey', 0);
  });

  it('substitutes every placeholder: literal region/account in the URIs, stage-variable markers elsewhere, binary types at the root', () => {
    const body = fs.readFileSync(api.substitutedSpecPath, 'utf8');
    expect(body).not.toMatch(/\{\{[A-Za-z_]+\}\}/);
    const spec = JSON.parse(body);
    expect(spec['x-amazon-apigateway-binary-media-types']).toEqual(['application/pdf', 'application/zip', 'application/octet-stream', 'image/*']);
    expect(spec.info.title).toBe('TenantAPILambda');
    expect(spec.basePath).toBe('/prod');
    expect(spec.securityDefinitions.sharedApigatewayTenantApiAuthorizer['x-amazon-apigateway-authorizer'].authorizerUri)
      .toBe('arn:aws:apigateway:ap-south-1:lambda:path/2015-03-31/functions/arn:aws:lambda:ap-south-1:111111111111:function:${stageVariables.authorizerFn}/invocations');
    let aws = 0, http = 0, mock = 0;
    for (const item of Object.values(spec.paths) as Record<string, { 'x-amazon-apigateway-integration': { type: string; uri?: string; connectionId?: string } }>[]) {
      for (const [m, op] of Object.entries(item)) {
        const i = op['x-amazon-apigateway-integration'];
        if (m === 'options') { mock++; continue; }
        if (i.type === 'aws_proxy') { aws++; expect(i.uri).toMatch(/^arn:aws:apigateway:ap-south-1:lambda:path\/2015-03-31\/functions\/arn:aws:lambda:ap-south-1:111111111111:function:\$\{stageVariables\.(identityFn|academicsFn|financeFn|analyticsFn)\}\/invocations$/); }
        else if (i.type === 'http_proxy') { http++; }
      }
    }
    expect({ aws, http, mock }).toEqual({ aws: 549, http: 0, mock: 389 });
    expect(body).toContain("'https://app.example.test'");
  });

  it('exposes a base URL without a trailing slash (callers append /path)', () => {
    const resolved = cdk.Stack.of(api).resolve(api.baseUrl) as { 'Fn::Join': [string, unknown[]] };
    const parts = resolved['Fn::Join'][1];
    expect(parts[0]).toBe('https://');
    expect(parts).toContain('.execute-api.ap-south-1.');
    expect(parts[parts.length - 1]).toBe('/prod'); // stage, no trailing slash
  });

  it('keeps access logs a week and sets a month on the execution log group', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
    template.hasResourceProperties('Custom::LogRetention', { RetentionInDays: 30, LogGroupName: Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([Match.stringLikeRegexp('^API-Gateway-Execution-Logs_')])]) }) });
  });

  it('throttles the unauthenticated calendar feed (R4B-9) and sign-in config (#1785) methods, and keeps ERROR logging with no data trace on every method', () => {
    const [stage] = Object.values(template.findResources('AWS::ApiGateway::Stage')).map((r) => r.Properties);
    expect(stage.MethodSettings).toEqual(expect.arrayContaining([
      expect.objectContaining({ ResourcePath: '/*', HttpMethod: '*', LoggingLevel: 'ERROR', DataTraceEnabled: false }),
      { ResourcePath: '/~1calendar-feeds~1{token}', HttpMethod: 'GET', LoggingLevel: 'ERROR', DataTraceEnabled: false, ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 },
      { ResourcePath: '/~1tenants~1sign-in-config', HttpMethod: 'GET', LoggingLevel: 'ERROR', DataTraceEnabled: false, ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
    ]));
    expect(stage.MethodSettings).toHaveLength(3);
  });

  it('refuses to synthesize without a bound environment (region/account must be literal)', () => {
    const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const stack = new cdk.Stack(app, 'Unbound');
    expect(() => new ApiGatewayLambda(stack, 'ApiB', {
      stageName: 'prod', corsAllowedOrigins: 'https://x',
      authorizerFunction: new lambda.Function(stack, 'A', { runtime: lambda.Runtime.PYTHON_3_12, handler: 'i.h', code: lambda.Code.fromInline('x') }),
      functionNames: stageVariableFunctionNames('basic'),
    })).toThrow(/CDK_DEFAULT_REGION/);
  });
});

describe('SharedInfraStack (Wave 2A dead API key / SSM / usage plan removal)', () => {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new SharedInfraStack(app, 'shared-infra-stack', {
    stageName: 'prod',
    corsAllowedOrigins: 'https://app.example.test',
    env: { account: '111111111111', region: 'ap-south-1' },
  });
  const template = Template.fromStack(stack);

  it('emits zero ApiKeys, UsagePlans, UsagePlanKeys, or tier-key SSM parameters', () => {
    template.resourceCountIs('AWS::ApiGateway::ApiKey', 0);
    template.resourceCountIs('AWS::ApiGateway::UsagePlan', 0);
    template.resourceCountIs('AWS::ApiGateway::UsagePlanKey', 0);
    template.resourceCountIs('AWS::SSM::Parameter', 0);
  });

  it('preserves TenantMappingTable (RETAIN) and TenantAPILambda outputs', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
    template.hasOutput('TenantApiLambdaRestApiId', { Export: { Name: 'TenantApiLambdaRestApiId' } });
    template.hasOutput('TenantApiLambdaUrl', { Export: { Name: 'TenantApiLambdaUrl' } });
  });
});
