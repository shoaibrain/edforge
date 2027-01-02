import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as destinations from "aws-cdk-lib/aws-lambda-destinations";
import * as lambdaNodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as events from "aws-cdk-lib/aws-events";
import * as eventsTargets from "aws-cdk-lib/aws-events-targets";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { NagSuppressions } from "cdk-nag";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import { type Construct } from "constructs";
import { type Table } from "aws-cdk-lib/aws-dynamodb";
import { IdentityProvider } from "./identity-provider";
import { LambdaService, serviceLogRetention } from "./lambda-service";
import { TenantTemplateNag } from "../cdknag/tenant-template-nag";
import { addTemplateTag } from "../utilities/helper-functions";
import { defaultServiceEnvironment } from "../utilities/ecs-utils";
import { grantApiBInvoke } from "../utilities/api-b-invoke";
import { FinanceSchedules, FunctionsErrorsAlarm, scheduledFunctionEnvironment, workerFunctionEnvironment } from "./finance-schedules";
import { ServiceJobsQueue, JobsDlqAlarm } from "./service-jobs-queue";
import { FinanceReconciliation, parseTenantList } from "../finance-reconciliation/finance-reconciliation";
import { FinanceErrorRateAlarm } from "./finance-alarms";
import { CoreIamAlarm } from "./core-iam-alarm";
import { CoreReconcile } from "../core-reconcile/core-reconcile";
import { PlatformHealthCheck } from "../platform-health/platform-health";
import { OperatorWatch } from "../platform-health/operator-watch";
import { AcademicReconcile, AcademicReconcileAlarm } from "./academic-reconcile";
import type { AuthClaimCheck } from "../utilities/auth-claim-check";
import * as lambdaEventSources from "aws-cdk-lib/aws-lambda-event-sources";
import { withApiBServiceUrls } from "../utilities/service-urls";
import { API_B_URL_EXPORT, serviceFunctionName } from "../utilities/function-names";
import { TENANT_API_LAMBDA_NAME } from "../shared-infra/api-gateway-lambda";
import { ContainerInfo } from "../interfaces/container-info";

/** Must match DEFAULT_FLAG_PARAM_PREFIX in libs/common-utils/src/runtime-flags.ts. */
export const CORE_FLAGS_PARAM_PREFIX = "/edforge/core-flags";
/** Must equal GATEWAY_SECRETS_PREFIX in finance gateway-secrets.service.ts. */
export const GATEWAY_SECRETS_PARAM_PREFIX = "/edforge/payment-gateways";
/** Must equal VAPID_PARAM_NAME in academics messaging/push/vapid-keys.ts. */
export const VAPID_PARAM_NAME = "/edforge/messaging/vapid";
import { EcsDynamoDB } from "./ecs-dynamodb";
import { PLATFORM_TABLE_NAME, platformTenantReadStatement } from "../bootstrap-template/platform-table";
import { CognitoPostAuthTrigger } from "../auth-events/cognito-post-auth-trigger";
import * as path from "path";
import * as fs from "fs";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";

const IEMIS_AUDIT_METRIC = { namespace: "EdForge/IEMIS", metricName: "AuditEmitFailures" } as const;

// The identity ids predate the academics filter (#517); they are kept so the
// deployed identity filter is not replaced.
const IEMIS_AUDIT_FILTER_IDS = {
  identity: { filter: "IemisAuditEmitFailureFilter", logGroup: "IdentityFunctionLogGroup" },
  academics: { filter: "AcademicsIemisAuditEmitFailureFilter", logGroup: "AcademicsFunctionLogGroup" },
} as const;

interface TenantTemplateStackProps extends cdk.StackProps {
  stageName: string;
  tenantId: string;
  tenantName: string;
  tenantMappingTable: Table;
  commitId: string;
  waveNumber?: string;
  tier: string;
  clientAppUrl: string; // EdForge application URL for email templates
  corsAllowedOrigins: string; // Comma-separated CORS origins (also used for Cognito callback URLs)
  eventBusName: string; // SBT Event Bus Name for microservice domain events
  useFederation: string;
  // SES account-email transport (Sprint 2). Threaded as plain strings to the
  // tenant Cognito pool; flag-gated by sesEnabled (default false → COGNITO_DEFAULT).
  sesEnabled?: boolean;
  sesFromEmail?: string;
  sesFromName?: string;
  sesReplyTo?: string;
  sesIdentityName?: string;
  sesConfigurationSetName?: string;
  /** CORE-9.B03 — access and ID token lifetime in minutes (POL-09); unset keeps Cognito's default. */
  tokenValidityMinutes?: number;
  tenantAdminMfaRequiredFrom?: string;
  authClaimCheck?: AuthClaimCheck;
}

/**
 * TenantTemplateStack - EdForge Education Management System

 * ACTIVE SERVICES:
 * - User Service: Manages users, authentication, and authorization
 * - School Service: Manages schools, students, teachers, classes, academic years, etc.
 * 
 * The stack dynamically deploys services based on service-info.json configuration.
 * Only the services defined in that configuration file will be deployed.
 */
export class TenantTemplateStack extends cdk.Stack {
  // Removed: productServiceUri and orderServiceUri - not needed for EdForge
  /** ABAC role per service, created with the ECS task role and shared with the Lambda role. */
  private readonly abacRoles = new Map<string, iam.Role>();
  private readonly storages = new Map<string, EcsDynamoDB>();

  constructor(scope: Construct, id: string, props: TenantTemplateStackProps) {
    super(scope, id, props);
    const waveNumber = props.waveNumber || "1";
    addTemplateTag(this, "TenantTemplateStack");
    TenantTemplateStack.checkOperatorTopicArn(this, process.env.CDK_PARAM_OPERATOR_TOPIC_ARN);

    const identityProvider = new IdentityProvider(this, "IdentityProvider", {
      tenantId: props.tenantId,
      tier: props.tier,
      clientAppUrl: props.clientAppUrl, // EdForge URL for branded email templates
      corsAllowedOrigins: props.corsAllowedOrigins,
      useFederation: props.useFederation,
      sesEnabled: props.sesEnabled,
      sesFromEmail: props.sesFromEmail,
      sesFromName: props.sesFromName,
      sesReplyTo: props.sesReplyTo,
      sesIdentityName: props.sesIdentityName,
      sesConfigurationSetName: props.sesConfigurationSetName,
      tokenValidityMinutes: props.tokenValidityMinutes,
    });

    // C0a (2026-04-17, corrective) — Cognito PostAuthentication trigger.
    // Attached to THIS tier's tenant user pool so every successful login by
    // a TenantAdmin/Teacher/Parent/Student emits a `LoginSuccess` analytics
    // event. Previously mis-wired against the control-plane pool, which only
    // sees system-admin logins — so the adoption-report's teacherLoginCadence
    // metric stayed at 0% forever. Function name is suffixed with the tier
    // so BASIC and future Advanced pools each get a distinct Lambda/log-group.
    new CognitoPostAuthTrigger(this, "CognitoLoginEmitter", {
      userPool: identityProvider.tenantUserPool,
      eventBusName: props.eventBusName,
      functionNameSuffix: props.tier.toLowerCase(),
      // Login-history seam: real users authenticate Amplify→Cognito and bypass
      // POST /auth/login, so the trigger writes the LOGIN_HISTORY row here.
      // Table name derived from `tier` — IDENTICAL to the academics→identity
      // grant below (~L630). V1 is BASIC-only where tenantName === tier ===
      // "basic", so this resolves to the real `edforge-identity-basic` table.
      // The identity table template is `edforge-identity-<TIER>` with <TIER>
      // filled by tenantName at synth; if a future tenant is ever provisioned
      // with tenantName !== tier, revisit this AND the academics grant together
      // (both share the coupling). Best-effort write, so a miss silently no-ops.
      identityTableName: `edforge-identity-${props.tier.toLowerCase()}`,
      tenantAdminMfaRequiredFrom: props.tenantAdminMfaRequiredFrom,
    });

    // CORE-10.B04 — one alarm over every Platform Core IAM failure metric. The
    // alarm budget is full, so it exists only once the owner opts in.
    if (process.env.CDK_PARAM_CORE_IAM_ALARM === "true") {
      new CoreIamAlarm(this, "CoreIamAlarm", { tier: props.tier, operatorTopicArn: process.env.CDK_PARAM_OPERATOR_TOPIC_ARN });
    }

    // CORE-10.B05 — nightly read-only R1–R12 reconciliation; its increase
    // signal feeds the alarm above.
    new CoreReconcile(this, "CoreReconcile", { tier: props.tier, userPool: identityProvider.tenantUserPool });

    // #1522 B — nightly read-only check of SQS triggers and tables; emails the operator topic, adds no alarm.
    if (process.env.CDK_PARAM_OPERATOR_TOPIC_ARN) {
      new PlatformHealthCheck(this, "PlatformHealthCheck", { tier: props.tier, operatorTopicArn: process.env.CDK_PARAM_OPERATOR_TOPIC_ARN });
      new OperatorWatch(this, "OperatorWatch", {
        tier: props.tier,
        operatorTopicArn: process.env.CDK_PARAM_OPERATOR_TOPIC_ARN,
        urls: (process.env.CDK_PARAM_UPTIME_URLS || process.env.CDK_PARAM_CLIENT_APP_URL || "https://edforge.app").split(","),
      });
    }

    // Deploy services configured in service-info.json
    {
      const data = fs.readFileSync(
        path.resolve(__dirname, "../service-info.json"),
        "utf8"
      );
      const jobContextKey = TenantTemplateStack.jobContextKeyReplacements(this);
      const replacements: { [key: string]: string } = {
        "<NAMESPACE>": props.tenantName,
        "<EVENT_BUS_NAME>": props.eventBusName, // SBT Event Bus Name for microservice domain events
        ...TenantTemplateStack.internalApiKeyReplacements(this),
        ...jobContextKey,
        ...TenantTemplateStack.cursorKeyReplacements(this),
        // <TIER> is deliberately NOT substituted here: createStorageIfNeeded()
        // derives the table construct id from the placeholder, and resolving it
        // early renames the tables (a replacement of the production data
        // tables). Other environment values get it after the table name is final.
      };

      let updateData = data;
      for (const [placeholder, replacement] of Object.entries(replacements)) {
        const regex = new RegExp(placeholder, "g");
        updateData = updateData.replace(regex, replacement);
      }

      const serviceInfo = JSON.parse(updateData);
      const containerInfo: ContainerInfo[] = serviceInfo.Containers;

      containerInfo.forEach((info) => {
        // Create storage if needed for the service
        const storage = this.createStorageIfNeeded(info, props.tenantName, props.tier);
        if (storage) this.storages.set(info.name, storage);

        this.createAbacRole(info, storage, identityProvider, props.tier);
      });

      {
        const sharpLayer = new lambda.LayerVersion(this, "SharpLayer", {
          code: lambda.Code.fromAsset(this.lambdaAssetPath("layers/sharp")),
          compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
          compatibleArchitectures: [lambda.Architecture.X86_64],
          description: "sharp (linux-x64) for the finance logo optimiser and identity profile photos",
        });
        const jobDeadLetterQueues: Record<string, sqs.IQueue> = {};
        const jobQueues: Record<string, sqs.IQueue> = {};
        // D6 — every service function's Errors feed one alarm (C0.4 alarm budget).
        const serviceErrorFunctions: Record<string, lambda.IFunction> = {};
        containerInfo.forEach((info) => {
          const abacRole = this.abacRoles.get(info.name);
          const storage = this.storages.get(info.name);
          if (!abacRole || !storage) return; // stateless containers (none today) get no function
          const svc = new LambdaService(this, `${info.name}-Lambda`, {
            serviceName: info.name,
            tier: props.tier,
            assetPath: this.lambdaAssetPath(info.name),
            // C2.6 — outside the VPC the Cloud Map service URLs do not resolve;
            // the function calls its siblings through API-B (shared-infra export).
            environment: withApiBServiceUrls(
              {
                ...defaultServiceEnvironment(this, identityProvider.identityDetails, props.authClaimCheck),
                ...(info.environment as unknown as Record<string, string>),
                // Nest's enableCors reads CORS_ORIGINS; the containers never needed it
                // (the frontend reaches API-A same-origin), a function on API-B does.
                ...(props.corsAllowedOrigins ? { CORS_ORIGINS: props.corsAllowedOrigins } : {}),
              },
              cdk.Fn.importValue(API_B_URL_EXPORT),
            ),
            layers: TenantTemplateStack.usesSharp(info.name) ? [sharpLayer] : undefined,
            logRetention: serviceLogRetention(info.name),
          });
          // C2.5 — API-B reaches the function through a stage variable, which
          // grants nothing by itself. shared-infra (API-B) deploys first.
          grantApiBInvoke(svc.fn);
          serviceErrorFunctions[info.name] = svc.fn;
          if (info.name === "identity" || info.name === "academics") {
            TenantTemplateStack.addIemisAuditEmitFailureFilter(this, info.name, svc.fn, svc.functionName);
          }
          if (info.name === "identity") {
            svc.fn.addEnvironment("ACADEMICS_TABLE_NAME", `edforge-academics-${props.tier.toLowerCase()}`);
            // Sprint 1 S1.12 moved off the container (C6.1). Both filters feed
            // the one metric this alarm watches, so it covers both services
            // without spending a second alarm (C0.4 budget).
            const emitFailureAlarm = new cloudwatch.Alarm(this, "IemisAuditEmitFailuresAlarm", {
              alarmName: `edforge-identity-iemis-audit-emit-failures-${props.tier.toLowerCase()}`,
              alarmDescription:
                "IEMIS audit events are being dropped due to DDB write failures in the " +
                "identity or academics function. Compliance-critical: an operator action " +
                "has happened but its audit row did not land. Runbook: " +
                'docs/operations/saraswati-oncall.md section "IEMIS audit emit failures".',
              metric: new cloudwatch.Metric({
                namespace: IEMIS_AUDIT_METRIC.namespace,
                metricName: IEMIS_AUDIT_METRIC.metricName,
                statistic: "Sum",
                period: cdk.Duration.minutes(5),
              }),
              threshold: 0,
              evaluationPeriods: 1,
              comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
              treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
            const opsTopicArn = process.env.CDK_PARAM_OPERATOR_TOPIC_ARN;
            if (opsTopicArn) {
              emitFailureAlarm.addAlarmAction(new cwActions.SnsAction(sns.Topic.fromTopicArn(this, "OperatorAlertTopicRef", opsTopicArn)));
            }

            // CORE-5.B08 — the identity jobs function (index.jobsHandler). The
            // academics worker invokes it with a signed job context to create or
            // reuse a guardian's portal account; it verifies the context with the
            // same key and runs on a session tagged with the job's tenant.
            const identityJobs = new LambdaService(this, `${info.name}-Jobs`, {
              serviceName: info.name,
              tier: props.tier,
              assetPath: this.lambdaAssetPath(info.name),
              environment: {
                ...defaultServiceEnvironment(this, identityProvider.identityDetails, props.authClaimCheck),
                ...(info.environment as unknown as Record<string, string>),
                JOB_CONTEXT_KEY: jobContextKey["<JOB_CONTEXT_KEY>"],
              },
              handler: "index.jobsHandler",
              nameSuffix: "jobs",
              logRetention: serviceLogRetention(info.name),
              timeout: cdk.Duration.seconds(60),
              description: `identity jobs (guardian portal provisioning on a signed job context), ${props.tier} tier`,
            });
            TenantTemplateStack.applyServicePrincipalGrants(this, {
              info,
              role: identityJobs.role,
              abacRole,
              tableArn: storage.table.tableArn,
              userPoolArn: identityProvider.tenantUserPool.userPoolArn,
              identityTableArn: `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-identity-${props.tier.toLowerCase()}`,
              academicsTableArn: `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-academics-${props.tier.toLowerCase()}`,
              additionalPolicyJson: TenantTemplateStack.renderAdditionalPolicy(info, identityProvider),
              additionalPolicyId: `${info.name}JobsAdditionalPolicy`,
            });
            // CORE-5.B14 — identity's event consumer: academics' signed
            // GuardianUnlinked events reach the same function.
            const unlinked = TenantTemplateStack.routeGuardianUnlinked(this, props.eventBusName, identityJobs.fn, props.tier);
            // CORE-6.B04 — identity's outbox (staff account effects) is swept on the same function.
            TenantTemplateStack.scheduleOutboxSweep(this, identityJobs.fn, props.tier, "identity");
            serviceErrorFunctions.identityjobs = identityJobs.fn;
            jobDeadLetterQueues["identity-events"] = unlinked.deadLetterQueue;
          }

          // C3.4 — finance's timers run as EventBridge Scheduler schedules on a
          // second function from the same bundle (index.scheduledHandler), with
          // the same grants; schedules ship DISABLED and are enabled once the
          // ECS timers are off (C3.5).
          // C3.11 — the IEMIS import's queue and worker (index.workerHandler). Rows
          // are staged in the reports-staging bucket under the tenant's ABAC
          // prefix, so the ABAC role gains put/get/delete on that sub-prefix.
          if (info.name === "academics") {
            const workerTimeout = cdk.Duration.seconds(900);
            const jobs = new ServiceJobsQueue(this, "AcademicsJobsQueue", { serviceName: info.name, tier: props.tier, workerTimeout });
            jobDeadLetterQueues[info.name] = jobs.deadLetterQueue;
            jobQueues[info.name] = jobs.queue;
            const worker = new LambdaService(this, `${info.name}-Worker`, {
              serviceName: info.name,
              tier: props.tier,
              assetPath: this.lambdaAssetPath(info.name),
              environment: workerFunctionEnvironment(withApiBServiceUrls(
                {
                  ...defaultServiceEnvironment(this, identityProvider.identityDetails, props.authClaimCheck),
                  ...(info.environment as unknown as Record<string, string>),
                  ACADEMICS_JOBS_QUEUE_URL: jobs.queue.queueUrl,
                },
                cdk.Fn.importValue(API_B_URL_EXPORT),
              )),
              handler: "index.workerHandler",
              nameSuffix: "worker",
              timeout: workerTimeout,
              description: `academics IEMIS-import worker (SQS), ${props.tier} tier`,
            });
            TenantTemplateStack.applyServicePrincipalGrants(this, {
              info,
              role: worker.role,
              abacRole,
              tableArn: storage.table.tableArn,
              userPoolArn: identityProvider.tenantUserPool.userPoolArn,
              identityTableArn: `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-identity-${props.tier.toLowerCase()}`,
              additionalPolicyJson: TenantTemplateStack.renderAdditionalPolicy(info, identityProvider),
              additionalPolicyId: `${info.name}WorkerAdditionalPolicy`,
            });
            TenantTemplateStack.grantCollectorPhotoPurge(worker.role, this.account, this.region);
            worker.fn.addEnvironment("DOCUMENTS_BUCKET", `edforge-documents-${this.account}-${this.region}`);
            jobs.queue.grantConsumeMessages(worker.role);
            serviceErrorFunctions.academicsworker = worker.fn;
            worker.fn.addEventSource(new lambdaEventSources.SqsEventSource(jobs.queue, { batchSize: 1, maxConcurrency: 2, reportBatchItemFailures: true, enabled: true }));
            // #1798 — message delivery has its own queue and its own mapping on
            // this worker, so a 900 s import never holds up a send. Not a new
            // function: the functions-errors alarm has no free metric slot.
            // Visibility must cover the worker's timeout, hence workerTimeout.
            const messaging = new ServiceJobsQueue(this, "MessagingQueue", { serviceName: "messaging", tier: props.tier, workerTimeout });
            jobDeadLetterQueues.messaging = messaging.deadLetterQueue;
            jobQueues.messaging = messaging.queue;
            messaging.queue.grantConsumeMessages(worker.role);
            messaging.queue.grantSendMessages(worker.role);
            messaging.queue.grantSendMessages(svc.role);
            worker.fn.addEnvironment("MESSAGING_QUEUE_URL", messaging.queue.queueUrl);
            svc.fn.addEnvironment("MESSAGING_QUEUE_URL", messaging.queue.queueUrl);
            worker.fn.addEventSource(new lambdaEventSources.SqsEventSource(messaging.queue, { batchSize: 10, maxConcurrency: 5, reportBatchItemFailures: true, enabled: true }));
            TenantTemplateStack.scheduleOutboxSweep(this, worker.fn, props.tier);
            // ACAD-10.B02 — nightly read-only academic reconciliation, on its own read-only role.
            const academicReconcile = new AcademicReconcile(this, "AcademicReconcile", {
              tier: props.tier,
              assetPath: this.lambdaAssetPath(info.name),
              userPool: identityProvider.tenantUserPool,
              academicsTableArn: storage.table.tableArn,
              academicsTableName: storage.table.tableName,
              eventBusName: props.eventBusName,
              activeStudentCount: process.env.CDK_PARAM_ACTIVE_STUDENT_COUNT === "true",
            });
            if (process.env.CDK_PARAM_ACAD_RECONCILE_ALARM === "true") {
              new AcademicReconcileAlarm(this, "AcademicReconcileAlarm", { tier: props.tier, fn: academicReconcile.service.fn, operatorTopicArn: process.env.CDK_PARAM_OPERATOR_TOPIC_ARN });
            }
            // CORE-13.B08 — identity's UserEmailChanged updates the guardian copies.
            jobDeadLetterQueues["academics-events"] = TenantTemplateStack.routeUserEmailChanged(this, props.eventBusName, worker.fn, props.tier).deadLetterQueue;
            TenantTemplateStack.routeStaffLeaveDecided(this, props.eventBusName, worker.fn, props.tier, jobDeadLetterQueues["academics-events"]);
            TenantTemplateStack.grantIdentityJobsInvoke(this, worker, props.tier);
            jobs.queue.grantSendMessages(svc.role);
            svc.fn.addEnvironment("ACADEMICS_JOBS_QUEUE_URL", jobs.queue.queueUrl);
            abacRole.addToPolicy(
              new iam.PolicyStatement({
                effect: iam.Effect.ALLOW,
                actions: ["s3:PutObject", "s3:PutObjectTagging", "s3:GetObject", "s3:DeleteObject"],
                resources: [`arn:aws:s3:::edforge-reports-staging-${this.account}-${this.region}/tenant=\${aws:PrincipalTag/tenant}/iemis-import/*`],
              }),
            );
          }

          if (info.name === "finance") {
            const scheduled = new LambdaService(this, `${info.name}-Scheduled`, {
              serviceName: info.name,
              tier: props.tier,
              assetPath: this.lambdaAssetPath(info.name),
              environment: scheduledFunctionEnvironment(withApiBServiceUrls(
                {
                  ...defaultServiceEnvironment(this, identityProvider.identityDetails, props.authClaimCheck),
                  ...(info.environment as unknown as Record<string, string>),
                },
                cdk.Fn.importValue(API_B_URL_EXPORT),
              )),
              handler: "index.scheduledHandler",
              nameSuffix: "scheduled",
              logRetention: serviceLogRetention(info.name),
              timeout: cdk.Duration.seconds(300),
              description: `finance timers on EventBridge Scheduler (recurring billing, overdue, unbilled-accounts check, sweep), ${props.tier} tier`,
            });
            TenantTemplateStack.applyServicePrincipalGrants(this, {
              info,
              role: scheduled.role,
              abacRole,
              tableArn: storage.table.tableArn,
              userPoolArn: identityProvider.tenantUserPool.userPoolArn,
              identityTableArn: `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-identity-${props.tier.toLowerCase()}`,
              additionalPolicyJson: TenantTemplateStack.renderAdditionalPolicy(info, identityProvider),
              additionalPolicyId: `${info.name}ScheduledAdditionalPolicy`,
            });
            new FinanceSchedules(this, "FinanceSchedules", { fn: scheduled.fn, enabled: true });
            // FIN-9.3 — read-only reconciliation, its own function and role
            // (Query on this table only). Schedules synthesize DISABLED unless
            // CDK_PARAM_FINANCE_RECONCILIATION_SCHEDULE=true; its alarm exists
            // only with CDK_PARAM_FINANCE_RECONCILIATION_ALARM=true (FIN-9.4, one alarm slot).
            const reconciliation = new FinanceReconciliation(this, "FinanceReconciliation", {
              tier: props.tier,
              tableName: storage.table.tableName,
              tableArn: storage.table.tableArn,
              tenantIds: parseTenantList(process.env.CDK_PARAM_FINANCE_RECONCILIATION_TENANTS),
              scheduleEnabled: process.env.CDK_PARAM_FINANCE_RECONCILIATION_SCHEDULE === "true",
              alarmEnabled: process.env.CDK_PARAM_FINANCE_RECONCILIATION_ALARM === "true",
              operatorTopicArn: process.env.CDK_PARAM_OPERATOR_TOPIC_ARN,
            });
            // C3.7 — the bulk jobs queue and its worker (index.workerHandler, 3,008 MB,
            // 900 s, sharp for the PDF exports). The API function and the ECS task
            // send; the worker consumes; JOBS_TRANSPORT (task definition) decides
            // whether anyone actually enqueues.
            const workerTimeout = cdk.Duration.seconds(900);
            const jobs = new ServiceJobsQueue(this, "FinanceJobsQueue", { serviceName: info.name, tier: props.tier, workerTimeout });
            jobDeadLetterQueues[info.name] = jobs.deadLetterQueue;
            jobQueues[info.name] = jobs.queue;
            const worker = new LambdaService(this, `${info.name}-Worker`, {
              serviceName: info.name,
              tier: props.tier,
              assetPath: this.lambdaAssetPath(info.name),
              environment: workerFunctionEnvironment(withApiBServiceUrls(
                {
                  ...defaultServiceEnvironment(this, identityProvider.identityDetails, props.authClaimCheck),
                  ...(info.environment as unknown as Record<string, string>),
                  FINANCE_JOBS_QUEUE_URL: jobs.queue.queueUrl,
                },
                cdk.Fn.importValue(API_B_URL_EXPORT),
              )),
              handler: "index.workerHandler",
              nameSuffix: "worker",
              logRetention: serviceLogRetention(info.name),
              memorySize: 3008,
              timeout: workerTimeout,
              layers: [sharpLayer],
              description: `finance bulk-jobs worker (SQS), ${props.tier} tier`,
            });
            TenantTemplateStack.applyServicePrincipalGrants(this, {
              info,
              role: worker.role,
              abacRole,
              tableArn: storage.table.tableArn,
              userPoolArn: identityProvider.tenantUserPool.userPoolArn,
              identityTableArn: `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-identity-${props.tier.toLowerCase()}`,
              additionalPolicyJson: TenantTemplateStack.renderAdditionalPolicy(info, identityProvider),
              additionalPolicyId: `${info.name}WorkerAdditionalPolicy`,
            });
            jobs.queue.grantConsumeMessages(worker.role);
            worker.fn.addEventSource(new lambdaEventSources.SqsEventSource(jobs.queue, { batchSize: 1, maxConcurrency: 2, reportBatchItemFailures: true, enabled: true }));
            jobs.queue.grantSendMessages(svc.role);
            svc.fn.addEnvironment("FINANCE_JOBS_QUEUE_URL", jobs.queue.queueUrl);

            Object.assign(serviceErrorFunctions, { financescheduled: scheduled.fn, financeworker: worker.fn, financereconciliation: reconciliation.fn });
            // FIN-9.10 — the alarm budget is full: the error-rate alarm exists
            // only once the owner opts in.
            if (process.env.CDK_PARAM_FINANCE_ERROR_RATE_ALARM === "true") {
              new FinanceErrorRateAlarm(this, "FinanceErrorRateAlarm", { tier: props.tier, operatorTopicArn: process.env.CDK_PARAM_OPERATOR_TOPIC_ARN });
            }
          }
          TenantTemplateStack.applyServicePrincipalGrants(this, {
            info,
            role: svc.role,
            abacRole,
            tableArn: storage.table.tableArn,
            userPoolArn: identityProvider.tenantUserPool.userPoolArn,
            identityTableArn: `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-identity-${props.tier.toLowerCase()}`,
            academicsTableArn: `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-academics-${props.tier.toLowerCase()}`,
            additionalPolicyJson: TenantTemplateStack.renderAdditionalPolicy(info, identityProvider),
            additionalPolicyId: `${info.name}LambdaAdditionalPolicy`,
          });
        });
        if (Object.keys(jobDeadLetterQueues).length > 0) {
          new JobsDlqAlarm(this, "JobsDlqAlarm", { tier: props.tier, deadLetterQueues: jobDeadLetterQueues, jobQueues });
        }
        // D6 — one alarm over the identity, academics and finance functions'
        // Errors plus API-B's 5XXError: a handled 500 is a normal Lambda
        // response, so only the API metric sees it.
        new FunctionsErrorsAlarm(this, "ServiceFunctionsErrorsAlarm", {
          alarmName: `edforge-service-functions-errors-${props.tier.toLowerCase()}`,
          description: "A service function (identity, academics or finance: HTTP, jobs, worker, scheduled or reconciliation) errored, or API-B answered a 5xx, in the last 5 minutes. Check /aws/lambda/edforge-<service>-* and the API-B access log.",
          functions: serviceErrorFunctions,
          metrics: {
            api5xx: new cloudwatch.Metric({
              namespace: "AWS/ApiGateway",
              metricName: "5XXError",
              dimensionsMap: { ApiName: TENANT_API_LAMBDA_NAME },
              statistic: "Sum",
              period: cdk.Duration.minutes(5),
            }),
          },
        });
      }

    }

    // ====================================================================
    // Sprint A.4.3 — Result-Batch Lambda + EventBridge + DLQ + Alarm
    //
    // Triggered by `ExamStatusTransitioned` events from academics-service
    // where `detail.toStatus === 'closed'`. Generates ResultCard rows
    // for the closed exam. See:
    //   - server/lib/result-generation/lambda/result-batch/handler.ts
    //   - docs/pilot-greenlight/a4-phase-3-plan.md
    //
    // V1 note: SNS-action on the error alarm is deferred to V1.5 because
    // tenant-template-stack doesn't currently have access to the operator
    // alert topic (lives in analytics-stack). For V1 the alarm is
    // CloudWatch-visible but doesn't page; Phase 4 smoke validates the
    // happy path. Pass `operatorAlertTopic` via props in V1.5 to wire SNS.
    // ====================================================================
    const academicsTableArn = `arn:aws:dynamodb:${this.region}:${this.account}:table/edforge-academics-${props.tier.toLowerCase()}`;

    const resultBatchLambda = new lambdaNodejs.NodejsFunction(
      this,
      "ResultBatchLambda",
      {
        functionName: `edforge-result-batch-${props.tier.toLowerCase()}`,
        runtime: lambda.Runtime.NODEJS_22_X,
        entry: path.join(
          __dirname,
          "../result-generation/lambda/result-batch/handler.ts"
        ),
        handler: "handler",
        memorySize: 1024,
        timeout: cdk.Duration.minutes(5),
        logRetention: logs.RetentionDays.ONE_MONTH,
        environment: {
          ACADEMICS_TABLE_NAME: `edforge-academics-${props.tier.toLowerCase()}`,
        },
        description:
          "A.4.3 — Generates ResultCard rows on exam.closed. Consumes " +
          "ExamStatusTransitioned events (toStatus=closed) from " +
          "edforge.academics-service.",
        bundling: {
          minify: false,
          sourceMap: false,
        },
      }
    );

    // IAM — scoped to academics table only. No identity access; ResultCards
    // are pure-academics. Lambda needs:
    //   - GetItem on Exam, GradingPolicy (via Query on GSI1)
    //   - Query on GSI1/GSI2/GSI3 for ExamCourse, ExamScore, Enrollment, Policy
    //   - TransactWriteItems for chunked ResultCard writes (idempotent
    //     via attribute_not_exists)
    //   - UpdateItem on the Exam row for the P1c result-generation status
    //     writeback (resultGenerationStatus → generated/failed). UpdateItem is
    //     a DISTINCT action from TransactWriteItems/PutItem; without it the
    //     best-effort writeback silently AccessDenies and the status sticks at
    //     `pending` forever.
    resultBatchLambda.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "dynamodb:GetItem",
          "dynamodb:Query",
          "dynamodb:TransactWriteItems",
          "dynamodb:PutItem", // PutItem is implicitly used by TransactWriteItems' Put op
          "dynamodb:UpdateItem", // P1c — exam result-generation status writeback
        ],
        resources: [
          academicsTableArn,
          `${academicsTableArn}/index/*`,
        ],
      })
    );

    // Per-Lambda DLQ — captures events that exhaust retries.
    // V1 design choice (see §8 #4 in a4-phase-3-plan.md): per-Lambda inline
    // DLQ vs shared event-dlq-stack. Inline is simpler and avoids touching
    // shared-infra-stack (R41 stays at 87.7%).
    const resultBatchDlq = new sqs.Queue(this, "ResultBatchDlq", {
      queueName: `edforge-result-batch-dlq-${props.tier.toLowerCase()}`,
      retentionPeriod: cdk.Duration.days(14),
    });

    // EventBridge rule — academics emits `ExamStatusTransitioned` (PascalCase
    // per current convention, not snake-dotted `exam.closed`). We filter on
    // detail.toStatus === 'closed' to scope to the lifecycle transition we care
    // about. B.2.2 migration to snake-dotted is V1.5 scope.
    new events.Rule(this, "ResultBatchExamClosedRule", {
      ruleName: `edforge-result-batch-exam-closed-${props.tier.toLowerCase()}`,
      description:
        "Routes ExamStatusTransitioned events with toStatus=closed → result-batch Lambda",
      eventBus: events.EventBus.fromEventBusName(
        this,
        "SbtEventBusForResultBatch",
        props.eventBusName
      ),
      eventPattern: {
        source: ["edforge.academics-service"],
        detailType: ["ExamStatusTransitioned"],
        detail: {
          toStatus: ["closed"],
        },
      },
      targets: [
        new eventsTargets.LambdaFunction(resultBatchLambda, {
          deadLetterQueue: resultBatchDlq,
          maxEventAge: cdk.Duration.minutes(60),
          retryAttempts: 2,
        }),
      ],
    });
    TenantTemplateStack.keepFailedEvents(resultBatchLambda, resultBatchDlq);

    // One alarm covers Lambda errors (code-level failures: DDB exceptions,
    // OOM, timeout) and DLQ depth (retries exhausted; operator redrives via
    // the SQS console). Cost-redesign C0.4 holds the account to ten alarms,
    // and both conditions mean the same thing to the operator: ResultCard
    // generation halted for an exam. Notifies the operator topic when
    // CDK_PARAM_OPERATOR_TOPIC_ARN is set.
    const resultBatchAlarm = new cloudwatch.Alarm(this, "ResultBatchLambdaErrorsAlarm", {
      alarmName: `edforge-result-batch-${props.tier.toLowerCase()}`,
      alarmDescription:
        "Result-batch Lambda errored or its DLQ holds events. ResultCard generation halted for the affected exam; check the function log, then redrive the DLQ.",
      metric: new cloudwatch.MathExpression({
        expression: "FILL(errors, 0) + FILL(dlq, 0)",
        usingMetrics: {
          errors: resultBatchLambda.metricErrors({
            period: cdk.Duration.minutes(5),
            statistic: "Sum",
          }),
          dlq: resultBatchDlq.metricApproximateNumberOfMessagesVisible({
            period: cdk.Duration.minutes(5),
            statistic: "Maximum",
          }),
        },
        period: cdk.Duration.minutes(5),
        label: "Result-batch errors + DLQ depth",
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    TenantTemplateStack.attachOperatorTopicAction(
      this,
      resultBatchAlarm,
      "ResultBatchOperatorTopicRef",
      process.env.CDK_PARAM_OPERATOR_TOPIC_ARN,
    );

    // CfnOutputs for post-deploy verification
    new cdk.CfnOutput(this, "ResultBatchLambdaArn", {
      value: resultBatchLambda.functionArn,
      description: "ARN of the result-batch Lambda (A.4.3)",
    });
    new cdk.CfnOutput(this, "ResultBatchDlqUrl", {
      value: resultBatchDlq.queueUrl,
      description: "DLQ URL for the result-batch Lambda",
    });

    new AwsCustomResource(this, "CreateTenantMapping", {
      installLatestAwsSdk: true,
      onCreate: {
        service: "DynamoDB",
        action: "putItem",
        physicalResourceId: PhysicalResourceId.of("CreateTenantMapping"),
        parameters: {
          TableName: props.tenantMappingTable.tableName,
          Item: {
            tenantId: { S: props.tenantId },
            stackName: { S: cdk.Stack.of(this).stackName },
            codeCommitId: { S: props.commitId },
            waveNumber: { S: waveNumber },
          },
        },
      },
      onUpdate: {
        service: "DynamoDB",
        action: "updateItem",
        physicalResourceId: PhysicalResourceId.of("CreateTenantMapping"),
        parameters: {
          TableName: props.tenantMappingTable.tableName,
          Key: {
            tenantId: { S: props.tenantId },
          },
          UpdateExpression: "set codeCommitId = :codeCommitId",
          ExpressionAttributeValues: {
            ":codeCommitId": { S: props.commitId },
          },
        },
      },
      onDelete: {
        service: "DynamoDB",
        action: "deleteItem",
        parameters: {
          TableName: props.tenantMappingTable.tableName,
          Key: {
            tenantId: { S: props.tenantId },
          },
        },
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: [props.tenantMappingTable.tableArn],
      }),
    });

    new cdk.CfnOutput(this, "TenantUserpoolId", {
      value: identityProvider.tenantUserPool.userPoolId,
    });

    new cdk.CfnOutput(this, "UserPoolClientId", {
      value: identityProvider.tenantUserPoolClient.userPoolClientId,
    });

    // Construct Cognito OIDC Well-Known Endpoint URL for tenant authentication
    // Format: https://cognito-idp.{region}.amazonaws.com/{userPoolId}/.well-known/openid-configuration
    // This URL is used by OAuth2/OIDC clients (e.g., NextAuth.js) for automatic endpoint discovery
    // Benefits: Eliminates manual URL construction, reduces configuration errors, aligns with Control Plane pattern
    const wellKnownUrl = `https://cognito-idp.${this.region}.amazonaws.com/${identityProvider.tenantUserPool.userPoolId}/.well-known/openid-configuration`;
    
    new cdk.CfnOutput(this, "TenantWellKnownUrl", {
      value: wellKnownUrl,
      description: "Cognito OIDC Well-Known Endpoint URL for tenant authentication",
    });

    new cdk.CfnOutput(this, "S3SourceVersion", {
      value: props.commitId,
    });

    // CDK Nag check (controlled by environment variable)
    if (process.env.CDK_NAG_ENABLED === "true") {
      new TenantTemplateNag(this, "TenantInfraNag", {
        tenantId: props.tenantId,
        tier: props.tier,
      });
    }
  }

  /**
   * Create DynamoDB storage if the service requires it
   * 
   * Table Naming Convention:
   * - Base name from service-info.txt: TABLE_NAME = "school-table"
   * - Tier suffix added automatically: "-${tenantName}" (e.g., "basic", "premium")
   * - Final table name: "school-table-basic" or "school-table-premium"
   * 
   * Example:
   * - Input: TABLE_NAME="school-table", tenantName="basic"
   * - Output: "school-table-basic"
   * 
   * This ensures each tier gets its own table while maintaining clear naming.
   */
  private createStorageIfNeeded(
    info: ContainerInfo,
    tenantName: string,
    tier: string = tenantName
  ): EcsDynamoDB | undefined {
    if (Object.prototype.hasOwnProperty.call(info, "database") && info.database?.kind === "dynamodb") {
      // Build table name: Handle <TIER> placeholder
      let baseTableName = info.environment?.TABLE_NAME || "";
      
      // Check if placeholder exists (case-insensitive)
      if (/<TIER>/i.test(baseTableName)) {
         // Replace <TIER> with tenantName
         baseTableName = baseTableName.replace(/<TIER>/i, tenantName);
      } else {
         // Legacy behavior: Append -tenantName if placeholder missing
         baseTableName = `${baseTableName}-${tenantName}`;
      }

      // Sanitize table name: replace underscores with hyphens and lowercase
      const tableName = baseTableName.replace(/_/g, "-").toLowerCase();
      
      const storage = new EcsDynamoDB(this, `${info.name}Storage`, {
        name: info.name,
        partitionKey: "tenantId",
        sortKey: info.database.sortKey || "",
        tableName: tableName,
        tenantName: tenantName,
      });

      // CRITICAL: Update environment variable with actual table name
      // This ensures the service uses the correct tier-specific table
      // e.g., school service will use "school-table-basic" not "school-table"
      info.environment.TABLE_NAME = storage.table.tableName;
      // Cost-redesign C3.7 — the jobs queue URLs in service-info.txt name the
      // queue by tier. Substituted here, after the table name is final and
      // never before: the table construct id above is derived from the
      // placeholder, and resolving it early would replace the tables.
      const env = info.environment as unknown as Record<string, string>;
      for (const [key, value] of Object.entries(env)) {
        if (key !== "TABLE_NAME" && typeof value === "string" && value.includes("<TIER>")) {
          env[key] = value.replace(/<TIER>/g, tier.toLowerCase());
        }
      }
      return storage;
    }
    return undefined;
  }

  /**
   * Create IAM task role for ECS service
   */
  private createAbacRole(
    info: ContainerInfo,
    storage: EcsDynamoDB | undefined,
    identityProvider: IdentityProvider,
    tier: string
  ): iam.Role | undefined {
    if (!storage) return undefined;
    const abacRole = new iam.Role(this, `${info.name}-ABACRole`, {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
      inlinePolicies: {
        DynamoDBTenantAccess: storage.policyDocument
      }
    });
    this.abacRoles.set(info.name, abacRole);
    if (info.name === 'finance') {
      // #1943 — per-school payment gateway credentials are SSM SecureStrings
      // (aws/ssm key) under the caller's own tenant tag, never in the table.
      const stack = cdk.Stack.of(this);
      abacRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ssm:GetParameter", "ssm:PutParameter", "ssm:DeleteParameter"],
          resources: [
            `arn:aws:ssm:${stack.region}:${stack.account}:parameter${GATEWAY_SECRETS_PARAM_PREFIX}/\${aws:PrincipalTag/tenant}/*`,
          ],
        })
      );
    }
    // Add Cognito permissions for Identity service (Cognito-first pattern)
    // Identity service needs to read user information from Cognito User Pool
    if (info.name === 'identity') {
      // Sprint C.0.7 — Per-school PDF branding upload/read.
      //
      // Identity service mints presigned URLs against the PDF-assets bucket
      // using TVM-issued tenant-scoped credentials. The ABAC role's S3
      // policy interpolates ${aws:PrincipalTag/tenant} into the resource
      // path, so the presigned URL CANNOT escape the caller's tenant
      // partition even if BrandingService constructs a wrong key.
      //
      // Bucket name follows the deterministic
      //   edforge-pdf-assets-{account}-{region}
      // convention from analytics-stack (C.0.6) — no CFN import, no
      // cross-stack export (R46 mitigation). The env var
      // PDF_ASSETS_BUCKET tells the container which bucket to sign for.
      const stack = cdk.Stack.of(this);
      const pdfAssetsBucketName =
        `edforge-pdf-assets-${stack.account}-${stack.region}`;
      abacRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          // PutObject for presigned uploads; GetObject for read-back (PDF
          // render endpoints in C.1+). NO DeleteObject — branding has no
          // delete path today, and the bucket is versioned so a delete
          // without DeleteObjectVersion would only stamp delete-markers
          // anyway. A "reset branding" UI can earn delete back with its
          // own ticket + IAM widening.
          actions: ['s3:PutObject', 's3:GetObject'],
          resources: [
            `arn:aws:s3:::${pdfAssetsBucketName}/tenants/\${aws:PrincipalTag/tenant}/*`,
          ],
        })
      );
      TenantTemplateStack.grantPhotoUploadAccess(abacRole, pdfAssetsBucketName);
      info.environment = info.environment || {};
      info.environment.PDF_ASSETS_BUCKET = pdfAssetsBucketName;
      TenantTemplateStack.grantDocumentsAccess(abacRole, info, stack.account, stack.region);

      // Sprint E.1 — IEMIS report CSV download. The report-aggregator Lambda
      // writes the generated CSV to the reports-staging bucket under keys
      // `tenant=<tenantId>/...`; identity mints a presigned GET URL so the
      // operator can download it (the bucket is private). Same ABAC scoping
      // as PDF assets: ${aws:PrincipalTag/tenant} resolves to the caller's
      // tenant, so the URL cannot read another tenant's report. Bucket name
      // follows the deterministic analytics-stack convention (no CFN export).
      const reportsStagingBucketName =
        `edforge-reports-staging-${stack.account}-${stack.region}`;
      abacRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['s3:GetObject'],
          resources: [
            `arn:aws:s3:::${reportsStagingBucketName}/tenant=\${aws:PrincipalTag/tenant}/*`,
          ],
        })
      );
      info.environment.REPORTS_STAGING_BUCKET = reportsStagingBucketName;
    }
    // Cost-redesign C3.11 — academics stages IEMIS import rows in the same
    // bucket (tenant=<id>/iemis-import/*). The container and the worker
    // function inherit this; the put/get/delete grant on that sub-prefix is
    // added to the ABAC role by the Lambda-services block.
    if (info.name === "academics") {
      info.environment = info.environment || {};
      info.environment.REPORTS_STAGING_BUCKET = `edforge-reports-staging-${this.account}-${this.region}`;
      // ACAD-8.B08/B09 — classwork attachments and student documents live in
      // the PDF-assets bucket (private, versioned, CORS for presigned PUT)
      // under tenants/<tenant>/academics/. Presigned with tenant-vended
      // credentials, so the tag-scoped resource keeps every URL inside the
      // caller's tenant. No DeleteObject: removing a file only unlinks it.
      const pdfAssetsBucketName = `edforge-pdf-assets-${this.account}-${this.region}`;
      abacRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3:PutObject", "s3:GetObject"],
          resources: [`arn:aws:s3:::${pdfAssetsBucketName}/tenants/\${aws:PrincipalTag/tenant}/academics/*`],
        }),
      );
      info.environment.PDF_ASSETS_BUCKET = pdfAssetsBucketName;
      TenantTemplateStack.grantDocumentsAccess(abacRole, info, this.account, this.region);
    }

    // Sprint F.1 — Finance bulk-PDF export grant. Extracted to a static
    // helper so `tenant-template-stack.spec.ts` can assert the role +
    // env-var wiring without standing up the full stack (which depends on
    // a build-generated `service-info.json`). The helper itself is a
    // no-op for non-finance containers; the if-guard lives inside it.
    TenantTemplateStack.applyFinancePdfGrant(this, info, abacRole);
    TenantTemplateStack.applyFinanceDirectReadGrant(this, info, abacRole, tier);
    TenantTemplateStack.applyIdentitySchoolPurgeGrant(this, info, abacRole, tier);
    TenantTemplateStack.applyAcademicsFinanceReadGrant(this, info, abacRole, tier);
    TenantTemplateStack.applyAcademicsIdentityStaffReadGrant(this, info, abacRole, tier);
    TenantTemplateStack.applyPlatformPlanReadGrant(this, info, abacRole);
    TenantTemplateStack.applyDataExportDownloadGrant(this, info, abacRole);

    // Add environment variables for TokenVendingMachine
    info.environment = info.environment || {};
    info.environment.IAM_ROLE_ARN = abacRole.roleArn;
    info.environment.REQUEST_TAG_KEYS_MAPPING_ATTRIBUTES = '{"tenant":"custom:tenantId"}';
    info.environment.IDP_DETAILS = JSON.stringify({
      issuer: identityProvider.identityDetails.details.issuer,
      audience: identityProvider.identityDetails.details.clientId
    });

    return abacRole;
  }
  /**
   * Cost-redesign C1.6 — the AdditionalPolicy JSON from service-info with the
   * tenant pool id substituted. Shared by the ECS task role and the Lambda role.
   */
  /** The HTTP functions that get the sharp layer: finance (logo optimiser) and identity (#1777 profile photos). */
  static usesSharp(serviceName: string): boolean {
    return serviceName === "finance" || serviceName === "identity";
  }

  /**
   * #1777 — profile photos are uploaded under `photo-upload/<tenant>/` on the
   * PDF-assets bucket, then checked and saved under `tenants/<tenant>/` by
   * identity. A bucket lifecycle rule expires the upload prefix after a day
   * (the role cannot delete, so the original bytes do not stay). Tag-scoped
   * to the caller's tenant, like every other grant on this bucket; no delete,
   * no list, no tagging.
   */
  static grantPhotoUploadAccess(abacRole: iam.Role, pdfAssetsBucketName: string): void {
    abacRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:PutObject', 's3:GetObject'],
        resources: [`arn:aws:s3:::${pdfAssetsBucketName}/photo-upload/\${aws:PrincipalTag/tenant}/*`],
      }),
    );
  }

  /**
   * Document storage (#1842): identity (staff and school papers) and
   * academics (student papers) read and write the documents bucket with
   * tenant-vended credentials. Put is limited to the caller's tenant prefix and
   * carries no tagging permission, so an upload cannot name its own scan tag;
   * Get is allowed only on objects the scanner tagged scan=clean; the tags
   * themselves are readable so a document's scan state can be reported. No
   * Delete and no List, as for the other buckets.
   */
  static grantDocumentsAccess(abacRole: iam.Role, info: ContainerInfo, account: string, region: string): void {
    const bucket = `edforge-documents-${account}-${region}`;
    const prefix = `arn:aws:s3:::${bucket}/tenants/\${aws:PrincipalTag/tenant}/documents/*`;
    abacRole.addToPolicy(new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions: ['s3:PutObject', 's3:GetObjectTagging'], resources: [prefix] }));
    abacRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['s3:GetObject'],
      resources: [prefix],
      conditions: { StringEquals: { 's3:ExistingObjectTag/scan': 'clean' } },
    }));
    info.environment = info.environment || {};
    info.environment.DOCUMENTS_BUCKET = bucket;
  }

  /**
   * #2431 — the academics worker deletes collector photos after 30 days. The
   * bucket is versioned, so it lists and deletes versions; both are limited to
   * the `collector/` folders, so no student, staff or school file is in reach.
   */
  static grantCollectorPhotoPurge(role: iam.IRole, account: string, region: string): void {
    const bucket = `arn:aws:s3:::edforge-documents-${account}-${region}`;
    const folder = 'tenants/*/documents/*/collector/*';
    role.addToPrincipalPolicy(new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions: ['s3:DeleteObject', 's3:DeleteObjectVersion'], resources: [`${bucket}/${folder}`] }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions: ['s3:ListBucketVersions'], resources: [bucket], conditions: { StringLike: { 's3:prefix': folder } } }));
  }

  /**
   * D6 — the tenant-stack alarms notify the operator topic only when
   * CDK_PARAM_OPERATOR_TOPIC_ARN is set: unset is a synth warning (they deploy
   * with no action), and a value that is not an SNS topic ARN fails the synth.
   */
  static checkOperatorTopicArn(scope: Construct, arn: string | undefined): void {
    if (!arn) {
      cdk.Annotations.of(scope).addWarningV2(
        "edforge:operator-topic-arn-unset",
        "CDK_PARAM_OPERATOR_TOPIC_ARN is not set: the service, jobs-DLQ, IEMIS-audit and result-batch alarms deploy with no SNS action. Set it to the edforge-alerts-operator topic ARN.",
      );
      return;
    }
    if (!/^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/.test(arn)) {
      throw new Error(`CDK_PARAM_OPERATOR_TOPIC_ARN is not an SNS topic ARN: ${arn}`);
    }
  }

  /**
   * Attach ALARM and OK SNS actions to a CloudWatch alarm when the operator
   * topic ARN is configured. Matches FunctionsErrorsAlarm's notification shape.
   */
  static attachOperatorTopicAction(
    scope: Construct,
    alarm: cloudwatch.Alarm,
    topicRefId: string,
    topicArn: string | undefined,
  ): void {
    if (!topicArn) return;
    const action = new cwActions.SnsAction(sns.Topic.fromTopicArn(scope, topicRefId, topicArn));
    alarm.addAlarmAction(action);
    alarm.addOkAction(action);
  }

  /**
   * #517 — identity and academics both log `iemis.audit.emit_failure` (each has
   * its own IemisAuditLogger). One filter per function log group, all feeding
   * the one metric the IemisAuditEmitFailuresAlarm watches.
   */
  static addIemisAuditEmitFailureFilter(
    scope: Construct,
    service: keyof typeof IEMIS_AUDIT_FILTER_IDS,
    fn: lambda.IFunction,
    functionName: string,
  ): logs.MetricFilter {
    const ids = IEMIS_AUDIT_FILTER_IDS[service];
    const filter = new logs.MetricFilter(scope, ids.filter, {
      logGroup: logs.LogGroup.fromLogGroupName(scope, ids.logGroup, `/aws/lambda/${functionName}`),
      metricNamespace: IEMIS_AUDIT_METRIC.namespace,
      metricName: IEMIS_AUDIT_METRIC.metricName,
      filterPattern: logs.FilterPattern.literal('"iemis.audit.emit_failure"'),
      metricValue: "1",
      defaultValue: 0,
    });
    filter.node.addDependency(fn);
    return filter;
  }

  static renderAdditionalPolicy(info: ContainerInfo, identityProvider: IdentityProvider): string | undefined {
    if (!info.policy) return undefined;
    return JSON.stringify(info.policy).replace(
      /<USER_POOL_ID>/g,
      identityProvider.identityDetails.details.userPoolId
    );
  }

  /**
   * Cost-redesign C1.6 — grants that make a principal a "service identity":
   * the ECS task role today, the Lambda execution role alongside it.
   *
   * In this order (the order is part of the deployed policy documents):
   *   1. the ABAC role trusts the principal for sts:AssumeRole + sts:TagSession
   *      only with a `tenant` session tag (aws:RequestTag/tenant);
   *   2. the principal may assume the ABAC role under the same condition;
   *   3. bootstrap DynamoDB access on the service table + indexes (login /
   *      tenant lookup happen before a JWT exists, so the TVM cannot be used);
   *   4. academics: GetItem on the identity table (archetype resolution —
   *      the 2026-06-04 GB2 degraded deploy);
   *   5. identity: the Cognito read actions on the tenant pool;
   *   6. the service's AdditionalPolicy from service-info (Cognito admin,
   *      SSM messages, …), attached as an inline iam.Policy.
   *
   * Static and expressed in primitives so `tenant-template-stack.spec.ts` can
   * exercise it against a bare stack (the full stack synth needs the generated
   * service-info.json and the SBT graph).
   */
  static applyServicePrincipalGrants(
    scope: Construct,
    opts: {
      info: ContainerInfo;
      role: iam.Role;
      abacRole: iam.Role;
      tableArn: string;
      userPoolArn: string;
      identityTableArn: string;
      academicsTableArn?: string;
      additionalPolicyJson?: string;
      additionalPolicyId: string;
    },
  ): void {
    const tenantTag = { StringLike: { "aws:RequestTag/tenant": "*" } };
    opts.abacRole.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        principals: [new iam.ArnPrincipal(opts.role.roleArn)],
        actions: ["sts:AssumeRole", "sts:TagSession"],
        conditions: tenantTag,
      })
    );
    opts.role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:AssumeRole", "sts:TagSession"],
        resources: [opts.abacRole.roleArn],
        conditions: tenantTag,
      })
    );
    opts.role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
        ],
        resources: [opts.tableArn, `${opts.tableArn}/index/*`],
      })
    );
    // Platform Core runtime flags (CORE-0.B04): each service reads only its own
    // parameter. The parameter is created by the operator on the first flip,
    // never by this stack, so a deploy cannot reset a flipped flag.
    const stack = cdk.Stack.of(scope);
    opts.role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [`arn:aws:ssm:${stack.region}:${stack.account}:parameter${CORE_FLAGS_PARAM_PREFIX}/${opts.info.name}`],
      })
    );
    if (opts.info.name === 'academics') {
      opts.role.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:GetItem"],
          resources: [opts.identityTableArn],
        })
      );
      // #1798 — the push sender reads the platform's VAPID key pair (one SecureString,
      // AWS managed key). The owner creates it once; this stack never writes it.
      opts.role.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ssm:GetParameter"],
          resources: [`arn:aws:ssm:${stack.region}:${stack.account}:parameter${VAPID_PARAM_NAME}`],
        })
      );
    }
    if (opts.info.name === 'identity') {
      opts.role.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "cognito-idp:AdminGetUser",
            "cognito-idp:AdminListGroupsForUser",
            "cognito-idp:ListUsersInGroup",
          ],
          resources: [opts.userPoolArn],
        })
      );
      // A grading period is deleted only once no exam or gradebook row in
      // academics refers to it (GSI1, GSI2), and a year's dates never move past
      // its attendance rows (GSI3, by date); read through these indexes only.
      if (opts.academicsTableArn) {
        opts.role.addToPolicy(
          new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: ["dynamodb:Query"],
            resources: [`${opts.academicsTableArn}/index/GSI1`, `${opts.academicsTableArn}/index/GSI2`, `${opts.academicsTableArn}/index/GSI3`],
          })
        );
      }
    }
    if (opts.additionalPolicyJson) {
      opts.role.attachInlinePolicy(
        new iam.Policy(scope, opts.additionalPolicyId, {
          document: iam.PolicyDocument.fromJson(JSON.parse(opts.additionalPolicyJson)),
        })
      );
    }
  }

  /**
   * CORE-5.B00 — every five minutes the academics worker delivers the outbox
   * items whose next attempt is due (a dispatch that failed after commit, or a
   * retry). The worker reads them from the sparse GSI15 with its own role,
   * which already has Query on the table's indexes.
   */
  /**
   * CORE-5.B08 — the academics worker invokes the identity jobs function, by
   * its fixed name, to provision a guardian's portal account.
   */
  static grantIdentityJobsInvoke(scope: Construct, worker: { role: iam.IRole; fn: lambda.Function }, tier: string): string {
    const name = serviceFunctionName("identity", tier, "jobs");
    worker.role.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["lambda:InvokeFunction"],
      resources: [cdk.Stack.of(scope).formatArn({ service: "lambda", resource: "function", resourceName: name, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME })],
    }));
    worker.fn.addEnvironment("IDENTITY_JOBS_FUNCTION_NAME", name);
    return name;
  }

  /**
   * CORE-5.B14 — academics' `GuardianUnlinked` events go to the identity jobs
   * function, which verifies their signature before acting. Retries for two
   * hours; what cannot be delivered, or fails in the function, lands in a DLQ
   * the jobs DLQ alarm watches.
   */
  static routeGuardianUnlinked(scope: Construct, eventBusName: string, identityJobsFn: lambda.IFunction, tier: string): { rule: events.Rule; deadLetterQueue: sqs.Queue } {
    const deadLetterQueue = new sqs.Queue(scope, "GuardianUnlinkedDlq", {
      queueName: `edforge-identity-events-dlq-${tier.toLowerCase()}`,
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });
    const rule = new events.Rule(scope, "GuardianUnlinkedRule", {
      ruleName: `edforge-guardian-unlinked-${tier.toLowerCase()}`,
      description: "Routes academics GuardianUnlinked (CORE-5.B14) and PortalAccessChanged (CORE-11.B01) events to the identity jobs function",
      eventBus: events.EventBus.fromEventBusName(scope, "SbtEventBusForGuardianUnlinked", eventBusName),
      eventPattern: { source: ["edforge.academics-service"], detailType: ["GuardianUnlinked", "PortalAccessChanged"] },
      targets: [new eventsTargets.LambdaFunction(identityJobsFn, { deadLetterQueue, maxEventAge: cdk.Duration.hours(2), retryAttempts: 8 })],
    });
    TenantTemplateStack.keepFailedEvents(identityJobsFn, deadLetterQueue);
    return { rule, deadLetterQueue };
  }

  /** CORE-13.B08 (DATA-13) — identity's `UserEmailChanged` to the academics worker, which updates the guardian copies. */
  static routeUserEmailChanged(scope: Construct, eventBusName: string, academicsWorkerFn: lambda.IFunction, tier: string): { rule: events.Rule; deadLetterQueue: sqs.Queue } {
    const deadLetterQueue = new sqs.Queue(scope, "UserEmailChangedDlq", {
      queueName: `edforge-academics-events-dlq-${tier.toLowerCase()}`,
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });
    const rule = new events.Rule(scope, "UserEmailChangedRule", {
      ruleName: `edforge-user-email-changed-${tier.toLowerCase()}`,
      description: "Routes identity UserEmailChanged events (CORE-13.B08) to the academics worker",
      eventBus: events.EventBus.fromEventBusName(scope, "SbtEventBusForUserEmailChanged", eventBusName),
      eventPattern: { source: ["edforge.identity-service"], detailType: ["UserEmailChanged"] },
      targets: [new eventsTargets.LambdaFunction(academicsWorkerFn, { deadLetterQueue, maxEventAge: cdk.Duration.hours(2), retryAttempts: 8 })],
    });
    TenantTemplateStack.keepFailedEvents(academicsWorkerFn, deadLetterQueue);
    return { rule, deadLetterQueue };
  }

  /** identity's `StaffLeaveDecided` to the academics worker, which tells the staff member. */
  static routeStaffLeaveDecided(scope: Construct, eventBusName: string, academicsWorkerFn: lambda.IFunction, tier: string, deadLetterQueue: sqs.IQueue): events.Rule {
    return new events.Rule(scope, "StaffLeaveDecidedRule", {
      ruleName: `edforge-staff-leave-decided-${tier.toLowerCase()}`,
      description: "Routes identity StaffLeaveDecided events to the academics worker",
      eventBus: events.EventBus.fromEventBusName(scope, "SbtEventBusForStaffLeaveDecided", eventBusName),
      eventPattern: { source: ["edforge.identity-service"], detailType: ["StaffLeaveDecided"] },
      targets: [new eventsTargets.LambdaFunction(academicsWorkerFn, { deadLetterQueue, maxEventAge: cdk.Duration.hours(2), retryAttempts: 8 })],
    });
  }

  /**
   * A rule's DLQ only receives events EventBridge could not hand to Lambda.
   * One the function accepts and then fails on is dropped after Lambda's own
   * retries unless the function names a failure destination.
   */
  private static keepFailedEvents(fn: lambda.IFunction, queue: sqs.IQueue): void {
    fn.configureAsyncInvoke({ onFailure: new destinations.SqsDestination(queue) });
  }

  static scheduleOutboxSweep(scope: Construct, workerFn: lambda.IFunction, tier: string, service: "academics" | "identity" = "academics"): events.Rule {
    return new events.Rule(scope, service === "academics" ? "AcademicsOutboxSweep" : "IdentityOutboxSweep", {
      description: `${service} outbox sweep, ${tier} tier`,
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new eventsTargets.LambdaFunction(workerFn, { event: events.RuleTargetInput.fromObject({ outboxSweep: true }), retryAttempts: 0 })],
    });
  }

  /**
   * Cost-redesign C1.6 — where scripts/build-lambda.sh leaves the bundles.
   * Fails loudly when the flag is on and the bundle is missing, instead of
   * synthesizing an empty asset.
   */
  private lambdaAssetPath(name: string): string {
    const dir = path.resolve(__dirname, "../../application/dist-lambda", name);
    if (!fs.existsSync(path.join(dir, name.startsWith("layers/") ? "nodejs" : "index.js"))) {
      throw new Error(
        `Lambda asset ${dir} is missing — run scripts/build-lambda.sh <svc> and build-sharp-layer.sh before synthesizing (scripts/deploy.sh does this)`,
      );
    }
    return dir;
  }

  /**
   * Sprint F.1 — Finance bulk-PDF export grant.
   *
   * The bulk-invoice / bulk-receipt PDF workers (Sprints F.3 / G.2) write
   * ZIP + merged-PDF artifacts to the short-lived pdfsBucket
   *   edforge-pdfs-{account}-{region}
   * provisioned in analytics-stack §1348-1373 with a 7d tag-based lifecycle
   * on objects tagged { lifecycle: 'pdf-jobs' }.
   *
   * The ABAC role's S3 policy interpolates ${aws:PrincipalTag/tenant} into
   * the resource path, so a presigned URL minted from one tenant's TVM
   * credentials cannot read another tenant's pdf-job output even if the
   * worker constructs a wrong key.
   *
   * `s3:PutObjectTagging` is required IN ADDITION to `s3:PutObject` because
   * every writer MUST tag its objects { lifecycle: 'pdf-jobs' } at PutObject
   * time (analytics-stack §1362-1366). Untagged objects survive the
   * lifecycle by design (audit-copy use case); AWS requires both
   * permissions to set tags via the PutObject API.
   *
   * Bucket name reconstructed from the deterministic naming convention
   * (no CFN export — R46 cross-stack collision mitigation). The
   * PDF_OUTPUT_BUCKET env var tells the finance container which bucket to
   * write to.
   *
   * No-op for any non-finance container.
   *
   * Exposed as a `static` method (not a private instance method) so the
   * tenant-template-stack.spec.ts harness can exercise the wiring against
   * a bare `iam.Role` without standing up the full `TenantTemplateStack`
   * (which reads a build-generated `service-info.json` and pulls in the
   * full ECS/VPC graph).
   */
  /**
   * CORE-1.B11 (SEC-15 containment): the service-to-service key. It used to be
   * sha256 of the tenant name, derivable by anyone who knows the name. Now a
   * Secrets Manager secret, generated once, reaches each function through a
   * CloudFormation dynamic reference (no runtime fetch, no new IAM). The
   * one-release INTERNAL_API_KEY_PREVIOUS was dropped by CORE-3.B12.
   */
  static internalApiKeyReplacements(scope: Construct): Record<string, string> {
    const secret = new secretsmanager.Secret(scope, "InternalApiKeySecret", {
      description: "Service-to-service x-internal-api-key (CORE-1.B11)",
      generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
    });
    NagSuppressions.addResourceSuppressions(secret, [
      {
        id: "AwsSolutions-SMG4",
        reason: "Read only at deploy time through a dynamic reference; an automatic rotation would leave every function on the old value until the next deploy. A key change is a deliberate two-release rollout (CORE-1.B11).",
      },
    ]);
    return {
      "<INTERNAL_API_KEY>": secret.secretValue.unsafeUnwrap(),
    };
  }

  /**
   * CORE-5.B01 — the key academics signs and verifies job contexts with
   * (`JOB_CONTEXT_KEY`), so a queued job no longer carries the operator's
   * token. Generated, never in the template: the functions get a
   * CloudFormation dynamic reference resolved at deploy time.
   */
  static jobContextKeyReplacements(scope: Construct): Record<string, string> {
    const secret = new secretsmanager.Secret(scope, "JobContextKeySecret", {
      description: "HMAC key for signed job contexts (CORE-5.B01)",
      generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
    });
    NagSuppressions.addResourceSuppressions(secret, [
      {
        id: "AwsSolutions-SMG4",
        reason: "Read only at deploy time through a dynamic reference; an automatic rotation would leave the functions on the old key until the next deploy, and every queued job would fail verification. A key change is a deliberate rollout (CORE-5.B01).",
      },
    ]);
    return { "<JOB_CONTEXT_KEY>": secret.secretValue.unsafeUnwrap() };
  }

  /**
   * CORE-13.B09 (SEC-18) — the key the services seal pagination cursors with
   * (`CURSOR_KEY`). Generated, never in the template, as the job-context key.
   */
  static cursorKeyReplacements(scope: Construct): Record<string, string> {
    const secret = new secretsmanager.Secret(scope, "CursorKeySecret", {
      description: "Key that seals pagination cursors (CORE-13.B09)",
      generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
    });
    NagSuppressions.addResourceSuppressions(secret, [
      {
        id: "AwsSolutions-SMG4",
        reason: "Read only at deploy time through a dynamic reference; an automatic rotation would leave the functions on the old key until the next deploy and every cursor a client holds would stop opening. A key change is a deliberate rollout (CORE-13.B09).",
      },
    ]);
    return { "<CURSOR_KEY>": secret.secretValue.unsafeUnwrap() };
  }

  static applyFinancePdfGrant(
    scope: Construct,
    info: ContainerInfo,
    abacRole: iam.IRole,
  ): void {
    if (info.name !== 'finance') {
      return;
    }
    const stack = cdk.Stack.of(scope);
    const pdfsBucketName = `edforge-pdfs-${stack.account}-${stack.region}`;
    abacRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:PutObject', 's3:GetObject', 's3:PutObjectTagging'],
        resources: [
          `arn:aws:s3:::${pdfsBucketName}/tenants/\${aws:PrincipalTag/tenant}/*`,
        ],
      }),
    );
    info.environment = info.environment || ({} as ContainerInfo['environment']);
    info.environment.PDF_OUTPUT_BUCKET = pdfsBucketName;
  }

  /**
   * CORE-3.B07/3.B08 — finance reads identity's academic-year rows and
   * academics' enrollment rows through its TVM session
   * (`finance/src/common/services/direct-reads.ts`) instead of the
   * `/internal/*` routes. Read-only, main table only (no index), and limited by
   * `dynamodb:LeadingKeys` to the session's tenant tag, so IAM keeps the
   * tenant boundary. The table name follows the same tier rule as the
   * academics → identity grant.
   */
  static applyFinanceDirectReadGrant(
    scope: Construct,
    info: ContainerInfo,
    abacRole: iam.IRole,
    tier: string,
  ): void {
    if (info.name !== 'finance') {
      return;
    }
    const stack = cdk.Stack.of(scope);
    const reads: Record<'IDENTITY_TABLE_NAME' | 'ACADEMICS_TABLE_NAME', { table: string; actions: string[] }> = {
      IDENTITY_TABLE_NAME: { table: `edforge-identity-${tier.toLowerCase()}`, actions: ['dynamodb:Query'] },
      ACADEMICS_TABLE_NAME: { table: `edforge-academics-${tier.toLowerCase()}`, actions: ['dynamodb:GetItem', 'dynamodb:Query'] },
    };
    info.environment = info.environment || ({} as ContainerInfo['environment']);
    for (const [envName, { table, actions }] of Object.entries(reads) as Array<[keyof typeof reads, { table: string; actions: string[] }]>) {
      abacRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions,
          resources: [`arn:aws:dynamodb:${stack.region}:${stack.account}:table/${table}`],
          conditions: {
            'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] },
          },
        }),
      );
      info.environment[envName] = table;
    }
  }

  /**
   * R4B-9 — the academics school-calendar read lays fee due dates from the
   * school's fee structures (`FEE_STRUCTURE#{schoolId}#…`) over the range. It
   * reads them from the finance table through its TVM session: read-only,
   * main table only (no index), and held to the session's tenant by
   * `dynamodb:LeadingKeys`. The table name follows the tier rule.
   */
  static applyAcademicsFinanceReadGrant(
    scope: Construct,
    info: ContainerInfo,
    abacRole: iam.IRole,
    tier: string,
  ): void {
    if (info.name !== 'academics') {
      return;
    }
    const stack = cdk.Stack.of(scope);
    const table = `edforge-finance-${tier.toLowerCase()}`;
    abacRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:Query'],
        resources: [`arn:aws:dynamodb:${stack.region}:${stack.account}:table/${table}`],
        conditions: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] },
        },
      }),
    );
    info.environment = info.environment || ({} as ContainerInfo['environment']);
    info.environment.FINANCE_TABLE_NAME = table;
  }

  /**
   * #2388 — the paper expiry warning reads the tenant's staff roles from the
   * identity table on the day it is sent, through a session tagged with the
   * outbox item's tenant: Query only, main table only (no index), and held to
   * that tenant by `dynamodb:LeadingKeys`.
   */
  static applyAcademicsIdentityStaffReadGrant(
    scope: Construct,
    info: ContainerInfo,
    abacRole: iam.IRole,
    tier: string,
  ): void {
    if (info.name !== 'academics') {
      return;
    }
    const stack = cdk.Stack.of(scope);
    abacRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:Query'],
        resources: [`arn:aws:dynamodb:${stack.region}:${stack.account}:table/edforge-identity-${tier.toLowerCase()}`],
        conditions: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] },
        },
      }),
    );
  }

  /**
   * #1958 — every service reads its tenant's plan row (`{tenantId}/PLAN`) from
   * the platform table to enforce the trial, read-only and suspended states.
   * Read-only, main table only, tenant-bound by `dynamodb:LeadingKeys`, no
   * index access: the tenant can read its own entitlement and cannot write it.
   * The platform table lives in controlplane-stack and is addressed by its
   * literal name, so there is no cross-stack export; deploy controlplane-stack
   * first. An empty `cdk diff` here would mean the grant is missing.
   */
  static applyPlatformPlanReadGrant(scope: Construct, info: ContainerInfo, abacRole: iam.IRole): void {
    const stack = cdk.Stack.of(scope);
    abacRole.addToPrincipalPolicy(
      platformTenantReadStatement(`arn:aws:dynamodb:${stack.region}:${stack.account}:table/${PLATFORM_TABLE_NAME}`),
    );
    info.environment = info.environment || ({} as ContainerInfo['environment']);
    info.environment.PLATFORM_TABLE_NAME = PLATFORM_TABLE_NAME;
  }

  /**
   * #1981 sibling — identity signs the download link for a school's own data
   * export with the caller's TVM session: GetObject only, only under
   * `tenants/${aws:PrincipalTag/tenant}/data-export/` in the pdfs bucket, so a
   * link can never reach another tenant's archive or the offboarding ones.
   * The export function in controlplane-stack writes those objects. No-op for
   * academics and finance.
   */
  static applyDataExportDownloadGrant(scope: Construct, info: ContainerInfo, abacRole: iam.IRole): void {
    if (info.name !== 'identity') return;
    const stack = cdk.Stack.of(scope);
    const bucket = `edforge-pdfs-${stack.account}-${stack.region}`;
    abacRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['s3:GetObject'],
      resources: [`arn:aws:s3:::${bucket}/tenants/\${aws:PrincipalTag/tenant}/data-export/*`],
    }));
    info.environment = info.environment || ({} as ContainerInfo['environment']);
    info.environment.DATA_EXPORT_BUCKET = bucket;
  }

  /**
   * R4B-8 — identity purges a `setup` school (`DELETE /schools/:id`,
   * `SchoolPurgeService`) through its TVM session: it queries and deletes the
   * school's rows in the academics and finance main tables (no index), held
   * to the session's tenant by `dynamodb:LeadingKeys`, and lists and deletes
   * the school's objects under the tenant-tagged prefixes of the PDF-assets
   * bucket. The bucket name and its existing `PDF_ASSETS_BUCKET` env var come
   * from the identity block above; the table names follow the tier rule.
   */
  static applyIdentitySchoolPurgeGrant(
    scope: Construct,
    info: ContainerInfo,
    abacRole: iam.IRole,
    tier: string,
  ): void {
    if (info.name !== 'identity') {
      return;
    }
    const stack = cdk.Stack.of(scope);
    const tables: Record<'ACADEMICS_TABLE_NAME' | 'FINANCE_TABLE_NAME', string> = {
      ACADEMICS_TABLE_NAME: `edforge-academics-${tier.toLowerCase()}`,
      FINANCE_TABLE_NAME: `edforge-finance-${tier.toLowerCase()}`,
    };
    info.environment = info.environment || ({} as ContainerInfo['environment']);
    abacRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:Query', 'dynamodb:BatchWriteItem', 'dynamodb:DeleteItem'],
        resources: Object.values(tables).map((t) => `arn:aws:dynamodb:${stack.region}:${stack.account}:table/${t}`),
        conditions: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] },
        },
      }),
    );
    info.environment.ACADEMICS_TABLE_NAME = tables.ACADEMICS_TABLE_NAME;
    info.environment.FINANCE_TABLE_NAME = tables.FINANCE_TABLE_NAME;
    const bucket = `edforge-pdf-assets-${stack.account}-${stack.region}`;
    const prefixes = ['schools', 'academics/students', 'academics/classwork'].map(
      (p) => `tenants/\${aws:PrincipalTag/tenant}/${p}/*`,
    );
    abacRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucket'],
        resources: [`arn:aws:s3:::${bucket}`],
        conditions: { StringLike: { 's3:prefix': prefixes } },
      }),
    );
    abacRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:DeleteObject'],
        resources: prefixes.map((p) => `arn:aws:s3:::${bucket}/${p}`),
      }),
    );
  }
}
