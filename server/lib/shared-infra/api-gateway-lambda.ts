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
/** #1858 B4 — the unauthenticated document verify read (QR on printed papers). Per stage, not per caller; answers are cacheable for a minute. */
export const DOC_VERIFY_THROTTLE_KEY = '/tenants/verify/{token}/GET';
export const DOC_VERIFY_THROTTLE = { rateLimit: 20, burstLimit: 40 };
/** #1938 — a school's public inquiry form (no authorizer; the token in the path is the credential). The service also counts sends per link and caller. */
export const PUBLIC_INQUIRY_FORM_THROTTLE_KEY = '/public-inquiries/{token}/GET';
export const PUBLIC_INQUIRY_SEND_THROTTLE_KEY = '/public-inquiries/{token}/POST';
export const PUBLIC_INQUIRY_FORM_THROTTLE = { rateLimit: 5, burstLimit: 10 };
export const PUBLIC_INQUIRY_SEND_THROTTLE = { rateLimit: 2, burstLimit: 5 };

/**
 * Stage-wide default throttle: a flood on any route is cut at API Gateway before it can take
 * the account's Lambda concurrency (and every school) with it. The busiest sampled hour was
 * about 2,700 requests, under 1 a second. A school opening the app together is far above that:
 * one person signing in and opening Today makes 30 to 70 requests, service-to-service permission
 * reads included, so 2,000 people over five minutes is about 250 a second.
 */
export const STAGE_DEFAULT_THROTTLE = { rateLimit: 500, burstLimit: 1000 };

/** How long a browser may reuse a preflight answer (Chrome's ceiling; Safari caps it at 10 minutes). */
export const PREFLIGHT_MAX_AGE_SECONDS = 7200;

/**
 * Lets the web app call this API from its own origins without the web host in between. Each
 * preflight answers the caller's origin when it is one of `origins`, the first otherwise, and
 * allows every header any route takes. The gateway's own refusals (401, 403, 429, 5xx) cannot
 * choose per caller, so they name the first origin only.
 */
function allowDirectCalls(spec: any, origins: string[]): void {
  const primary = origins[0];
  const listed = origins.filter((o) => /^https?:\/\/[A-Za-z0-9.:-]+$/.test(o));
  const preflights: any[] = Object.values<any>(spec.paths).flatMap((path) => (path.options ? [path.options] : []));
  const parameter = (name: string) => `method.response.header.Access-Control-${name}`;
  const allowedHeaders = [
    ...new Set<string>(
      preflights.flatMap((o) =>
        o['x-amazon-apigateway-integration'].responses.default.responseParameters[parameter('Allow-Headers')].slice(1, -1).split(','),
      ),
    ),
  ].join(',');
  const echoListedOrigin = [
    '#set($origin = $input.params("origin"))##',
    '#if($origin == "")#set($origin = $input.params("Origin"))#end##',
    `#if(${listed.map((o) => `$origin == "${o}"`).join(' || ')})##`,
    '#set($context.responseOverride.header.Access-Control-Allow-Origin = $origin)##',
    '#end##',
  ].join('\n');

  for (const options of preflights) {
    Object.assign(options.responses['204'].headers, { 'Access-Control-Max-Age': { type: 'string' }, Vary: { type: 'string' } });
    const answer = options['x-amazon-apigateway-integration'].responses.default;
    Object.assign(answer.responseParameters, {
      [parameter('Allow-Headers')]: `'${allowedHeaders}'`,
      [parameter('Max-Age')]: `'${PREFLIGHT_MAX_AGE_SECONDS}'`,
      'method.response.header.Vary': "'Origin'",
    });
    if (listed.length) answer.responseTemplates = { 'application/json': echoListedOrigin };
  }

  const refusal = { responseParameters: { 'gatewayresponse.header.Access-Control-Allow-Origin': `'${primary}'` } };
  spec['x-amazon-apigateway-gateway-responses'] = { DEFAULT_4XX: refusal, DEFAULT_5XX: refusal };
}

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
    const corsOrigins = props.corsAllowedOrigins.split(',').map((o) => o.trim()).filter(Boolean);
    const primaryCorsOrigin = corsOrigins[0];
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

    const spec = JSON.parse(body);
    allowDirectCalls(spec, corsOrigins);
    body = JSON.stringify(spec, null, 2);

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
          '/*/*': {
            dataTraceEnabled: false,
            loggingLevel: apigateway.MethodLoggingLevel.ERROR,
            throttlingRateLimit: STAGE_DEFAULT_THROTTLE.rateLimit,
            throttlingBurstLimit: STAGE_DEFAULT_THROTTLE.burstLimit,
          },
          // R4B-9 — the calendar feed has no authorizer (its secret is in the path), so it
          // gets its own method throttle against token guessing and runaway subscribers.
          [CALENDAR_FEED_THROTTLE_KEY]: {
            dataTraceEnabled: false,
            loggingLevel: apigateway.MethodLoggingLevel.ERROR,
            throttlingRateLimit: CALENDAR_FEED_THROTTLE.rateLimit,
            throttlingBurstLimit: CALENDAR_FEED_THROTTLE.burstLimit,
          },
          [DOC_VERIFY_THROTTLE_KEY]: {
            dataTraceEnabled: false,
            loggingLevel: apigateway.MethodLoggingLevel.ERROR,
            throttlingRateLimit: DOC_VERIFY_THROTTLE.rateLimit,
            throttlingBurstLimit: DOC_VERIFY_THROTTLE.burstLimit,
          },
          [PUBLIC_INQUIRY_FORM_THROTTLE_KEY]: {
            dataTraceEnabled: false,
            loggingLevel: apigateway.MethodLoggingLevel.ERROR,
            throttlingRateLimit: PUBLIC_INQUIRY_FORM_THROTTLE.rateLimit,
            throttlingBurstLimit: PUBLIC_INQUIRY_FORM_THROTTLE.burstLimit,
          },
          [PUBLIC_INQUIRY_SEND_THROTTLE_KEY]: {
            dataTraceEnabled: false,
            loggingLevel: apigateway.MethodLoggingLevel.ERROR,
            throttlingRateLimit: PUBLIC_INQUIRY_SEND_THROTTLE.rateLimit,
            throttlingBurstLimit: PUBLIC_INQUIRY_SEND_THROTTLE.burstLimit,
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
