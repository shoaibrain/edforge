import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import { Construct } from 'constructs';
import type * as sbt from '@cdklabs/sbt-aws';
import { PLATFORM_TABLE_NAME } from './platform-table';

/** Must equal SIGNUP_EVENT_SOURCE and the detail types in lambda/signup/signup-core.ts and the provisioner (tenant-lifecycle/signup-provisioner.ts). */
const SIGNUP_SOURCE = 'edforge.signup';
const SIGNUP_APPROVED = 'SignupApproved';
const SIGNUP_REFUSED = 'SignupProvisionRefused';

export interface SignupServiceProps {
  readonly eventManager: sbt.IEventManager;
  readonly table: cdk.aws_dynamodb.ITable;
  /** The sign-up page's origin, the only one the browser may call from. */
  readonly allowedOrigin: string;
  /** The page that reads `?id=&token=` and POSTs them to /signup/verify. */
  readonly verifyUrlBase: string;
  readonly sesFromAddress: string;
  /** Secrets Manager secret holding the Turnstile secret key; the function reads it at run time. */
  readonly turnstileSecretArn: string;
}

/**
 * #1958 slice 4b — the public sign-up service. Three functions with three sets of rights:
 *  - api (public): the request, its e-mail lock, its verify token and rate counters, plus sending the mail;
 *  - verify (public, needs the e-mail token): the transaction that takes the school lock and a trial slot;
 *  - worker (not public): applies the provisioner's answers, re-emits stuck approvals, approves GENERIC schools.
 * Built only when CDK_PARAM_SIGNUP_ENABLED=true, so a deploy creates nothing public until the owner switches it on.
 */
export class SignupService extends Construct {
  public readonly api: apigwv2.HttpApi;
  public readonly apiFn: lambda.Function;
  public readonly verifyFn: lambda.Function;
  public readonly workerFn: lambda.Function;

  constructor(scope: Construct, id: string, props: SignupServiceProps) {
    super(scope, id);
    const em = props.eventManager;
    const bus = events.EventBus.fromEventBusName(this, 'SbtBus', em.busName);
    const fn = (name: string, entry: string, description: string, timeout: number, environment: Record<string, string>) =>
      new lambdaNodejs.NodejsFunction(this, name, {
        functionName: `edforge-signup-${name.toLowerCase()}`,
        runtime: lambda.Runtime.NODEJS_22_X,
        entry: path.join(__dirname, 'lambda/signup', entry),
        handler: 'handler',
        timeout: cdk.Duration.seconds(timeout),
        memorySize: 256,
        logRetention: logs.RetentionDays.ONE_MONTH,
        description,
        environment: { PLATFORM_TABLE_NAME, ...environment },
      });
    const keys = (...prefixes: string[]) => ({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': prefixes } });
    const putApprovedOnly = {
      StringEquals: { 'events:source': SIGNUP_SOURCE, 'events:detail-type': SIGNUP_APPROVED },
    };

    this.apiFn = fn('Api', 'signup-api.ts', '#1958 — public sign-up: creates the request and sends the verification e-mail.', 15, {
      VERIFY_URL_BASE: props.verifyUrlBase,
      SES_FROM: props.sesFromAddress,
      TURNSTILE_SECRET_ARN: props.turnstileSecretArn,
    });
    this.apiFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'CreateSignupRows',
      actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
      resources: [props.table.tableArn],
      conditions: keys('SIGNUP#*', 'LOCK#email#*', 'RATE#*'),
    }));
    this.apiFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadForResendAndCapacity',
      actions: ['dynamodb:GetItem'],
      resources: [props.table.tableArn],
      conditions: keys('SIGNUP#*', 'LOCK#email#*', 'PLATFORM#CAPS'),
    }));
    this.apiFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadCaptchaSecret',
      actions: ['secretsmanager:GetSecretValue'],
      resources: [props.turnstileSecretArn],
    }));
    this.apiFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'SendVerificationMail',
      actions: ['ses:SendEmail'],
      resources: ['*'],
      conditions: { StringEquals: { 'ses:FromAddress': props.sesFromAddress } },
    }));

    this.verifyFn = fn('Verify', 'signup-verify.ts', '#1958 — confirms the sign-up e-mail; takes the school lock and a trial slot and emits SignupApproved.', 15, {
      EVENT_BUS_NAME: em.busName,
    });
    this.verifyFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'VerifySignupRows',
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'],
      resources: [props.table.tableArn],
      conditions: keys('SIGNUP#*', 'LOCK#*', 'PLATFORM#CAPS'),
    }));
    this.verifyFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'PublishSignupApproved',
      actions: ['events:PutEvents'],
      resources: [bus.eventBusArn],
      conditions: putApprovedOnly,
    }));

    this.workerFn = fn('Worker', 'signup-worker.ts', '#1958 — applies provisioning answers, re-emits stuck approvals and approves GENERIC schools (invoke only).', 60, {
      EVENT_BUS_NAME: em.busName,
      SUCCESS_DETAIL_TYPE: em.events.provisionSuccess.detailType,
      FAILURE_DETAIL_TYPE: em.events.provisionFailure.detailType,
    });
    this.workerFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ApplySignupResults',
      actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
      resources: [props.table.tableArn],
      conditions: keys('SIGNUP#*', 'LOCK#email#*', 'LOCK#emis#*', 'PLATFORM#CAPS'),
    }));
    // The trial PLAN row's key is a bare tenant id. The provisioner derives UUID-shaped ids, so only that shape may be put: no sign-up, lock, cap or rate row.
    this.workerFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WriteTrialPlanRow',
      actions: ['dynamodb:PutItem'],
      resources: [props.table.tableArn],
      conditions: keys('????????-????-????-????-????????????'),
    }));
    this.workerFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'SweepApprovedSignups',
      actions: ['dynamodb:Query'],
      resources: [`${props.table.tableArn}/index/GSI1`],
    }));
    this.workerFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'PublishSignupApproved',
      actions: ['events:PutEvents'],
      resources: [bus.eventBusArn],
      conditions: putApprovedOnly,
    }));

    const target = () => new targets.LambdaFunction(this.workerFn, { retryAttempts: 2 });
    new events.Rule(this, 'ProvisionAnswers', {
      eventBus: bus,
      eventPattern: { source: [em.applicationPlaneEventSource], detailType: [em.events.provisionSuccess.detailType, em.events.provisionFailure.detailType] },
      targets: [target()],
    });
    new events.Rule(this, 'ProvisionRefusals', {
      eventBus: bus,
      eventPattern: { source: [SIGNUP_SOURCE], detailType: [SIGNUP_REFUSED] },
      targets: [target()],
    });
    new events.Rule(this, 'Sweep', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(10)),
      targets: [target()],
    });

    this.api = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: 'edforge-signup',
      description: '#1958 — public sign-up (CAPTCHA, e-mail verification).',
      corsPreflight: {
        allowOrigins: [props.allowedOrigin],
        allowMethods: [apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.OPTIONS],
        allowHeaders: ['content-type'],
        maxAge: cdk.Duration.hours(1),
      },
    });
    const signup = new HttpLambdaIntegration('SignupIntegration', this.apiFn);
    this.api.addRoutes({ path: '/signup', methods: [apigwv2.HttpMethod.POST], integration: signup });
    this.api.addRoutes({ path: '/signup/resend', methods: [apigwv2.HttpMethod.POST], integration: signup });
    this.api.addRoutes({ path: '/signup/verify', methods: [apigwv2.HttpMethod.POST], integration: new HttpLambdaIntegration('VerifyIntegration', this.verifyFn) });
    const stage = this.api.defaultStage?.node.defaultChild as apigwv2.CfnStage;
    stage.defaultRouteSettings = { throttlingRateLimit: 5, throttlingBurstLimit: 10 };
    const accessLogs = new logs.LogGroup(this, 'AccessLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY });
    stage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({ requestId: '$context.requestId', ip: '$context.identity.sourceIp', time: '$context.requestTime', route: '$context.routeKey', status: '$context.status', latency: '$context.responseLatency' }),
    };

    new cdk.CfnOutput(this, 'SignupApiUrl', { value: this.api.apiEndpoint, description: 'Public sign-up API base URL' });
  }
}
