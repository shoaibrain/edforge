import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import * as fs from 'fs';
import * as path from 'path';

/** API-B's name; the tenant stack's service alarm reads its 5XXError by this ApiName dimension. */
export const TENANT_API_LAMBDA_NAME = 'TenantAPILambda';

/** R4B-9 — the unauthenticated ICS feed route's method-settings key and stage throttle. */
export const CALENDAR_FEED_THROTTLE_KEY = '/calendar-feeds/{token}/GET';
export const CALENDAR_FEED_THROTTLE = { rateLimit: 5, burstLimit: 10 };
/** #1785 — the unauthenticated sign-in config read. The throttle is per stage, not per caller, so it is set well above sign-in traffic and the answer is cacheable. */
export const SIGN_IN_CONFIG_THROTTLE_KEY = '/tenants/sign-in-config/GET';
export const SIGN_IN_CONFIG_THROTTLE = { rateLimit: 50, burstLimit: 100 };

export interface ApiGatewayLambdaProps {
  stageName: string;
  corsAllowedOrigins: string;
  /**
   * The shared tenant authorizer (`ApiGateway.authorizerFunction`). It is
   * referenced, never re-created: its logical ID and physical name must not
   * move (R41.A.hotfix2, the export-lock incident of 2026-05-23).
   */
  authorizerFunction: lambda.IFunction;
  /** Stage variable → deterministic function name (utilities/function-names.ts). */
  functionNames: Record<'identityFn' | 'academicsFn' | 'financeFn' | 'analyticsFn', string>;
}

/**
 * API-B — the serverless REST API (cost-redesign C2.4, TARGET §2).
 *
 * Imports the generated `tenant-api-lambda.json` (C2.2) with stage-variable
 * Lambda integrations and literal synth-time region/account in the authorizer
 * and integration URIs. Five stage variables: the authorizer function name
 * (`authorizerFn`) plus one per service function. Each function grants
 * `apigateway.amazonaws.com` invoke scoped to this API's ARN in its own stack.
 */
export class ApiGatewayLambda extends Construct {
  public readonly restApi: apigateway.SpecRestApi;
  public readonly substitutedSpecPath: string;
  /** https://<id>.execute-api.<region>.amazonaws.com/<stage> — no trailing slash; callers append "/path". */
  public readonly baseUrl: string;

  constructor(scope: Construct, id: string, props: ApiGatewayLambdaProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);
    if (cdk.Token.isUnresolved(stack.region) || cdk.Token.isUnresolved(stack.account)) {
      throw new Error(
        'API-B needs CDK_DEFAULT_REGION and CDK_DEFAULT_ACCOUNT in the synth environment: the ' +
          'authorizer and Lambda integration URIs must carry literal region/account at import time.',
      );
    }

    const specPath = path.join(__dirname, '../tenant-api-lambda.json');
    const primaryCorsOrigin = props.corsAllowedOrigins.split(',')[0].trim();
    const replacements: Record<string, string> = {
      '{{version}}': '1.0.0',
      '{{API_TITLE}}': 'TenantAPILambda',
      '{{stage}}': props.stageName,
      '{{CORS_ALLOWED_ORIGIN}}': primaryCorsOrigin,
      '{{authorizer_function}}': '${stageVariables.authorizerFn}',
      '{{region}}': stack.region,
      '{{account_id}}': stack.account,
    };
    let body = fs.readFileSync(specPath, 'utf-8');
    for (const [placeholder, value] of Object.entries(replacements)) body = body.split(placeholder).join(value);
    const leftover = body.match(/\{\{[A-Za-z_]+\}\}/);
    if (leftover) throw new Error(`API-B spec still carries the placeholder ${leftover[0]} after substitution`);

    const cdkOutDir = cdk.App.of(this)?.outdir ?? path.join(process.cwd(), 'cdk.out');
    fs.mkdirSync(cdkOutDir, { recursive: true });
    this.substitutedSpecPath = path.join(cdkOutDir, 'tenant-api-lambda.substituted.json');
    fs.writeFileSync(this.substitutedSpecPath, body, 'utf-8');

    const accessLogs = new logs.LogGroup(this, 'AccessLogs', { retention: logs.RetentionDays.ONE_WEEK });

    this.restApi = new apigateway.SpecRestApi(this, 'TenantApiLambda', {
      restApiName: TENANT_API_LAMBDA_NAME,
      description: 'EdForge tenant API on Lambda (strangler API-B; generated from tenant-api-prod.json + route-map.json)',
      apiDefinition: apigateway.ApiDefinition.fromAsset(this.substitutedSpecPath),
      cloudWatchRole: true,
      minCompressionSize: cdk.Size.kibibytes(1),
      deployOptions: {
        stageName: props.stageName,
        accessLogDestination: new apigateway.LogGroupLogDestination(accessLogs),
        accessLogFormat: apigateway.AccessLogFormat.jsonWithStandardFields({
          caller: false, httpMethod: true, ip: false, protocol: false, requestTime: true,
          resourcePath: true, responseLength: true, status: true, user: false,
        }),
        methodOptions: {
          '/*/*': { dataTraceEnabled: false, loggingLevel: apigateway.MethodLoggingLevel.ERROR },
          // R4B-9 — the calendar feed has no authorizer (its secret is in the path), so it
          // gets its own method throttle against token guessing and runaway subscribers.
          [CALENDAR_FEED_THROTTLE_KEY]: {
            dataTraceEnabled: false,
            loggingLevel: apigateway.MethodLoggingLevel.ERROR,
            throttlingRateLimit: CALENDAR_FEED_THROTTLE.rateLimit,
            throttlingBurstLimit: CALENDAR_FEED_THROTTLE.burstLimit,
          },
          [SIGN_IN_CONFIG_THROTTLE_KEY]: {
            dataTraceEnabled: false,
            loggingLevel: apigateway.MethodLoggingLevel.ERROR,
            throttlingRateLimit: SIGN_IN_CONFIG_THROTTLE.rateLimit,
            throttlingBurstLimit: SIGN_IN_CONFIG_THROTTLE.burstLimit,
          },
        },
        variables: {
          authorizerFn: props.authorizerFunction.functionName,
          ...props.functionNames,
        },
      },
    });

    this.baseUrl = `https://${this.restApi.restApiId}.execute-api.${stack.region}.${stack.urlSuffix}/${props.stageName}`;

    new logs.LogRetention(this, 'ExecutionLogRetention', {
      logGroupName: `API-Gateway-Execution-Logs_${this.restApi.restApiId}/${props.stageName}`,
      retention: logs.RetentionDays.ONE_MONTH,
    });

    props.authorizerFunction.addPermission('ApiBAuthorizerPermission', {
      principal: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${this.restApi.restApiId}/authorizers/*`,
    });
  }
}
