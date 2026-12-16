import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface DeployWebhookBridgeProps {
  readonly profile: string;
  readonly projectName: string;
  readonly projectArn: string;
  /** owner/name of the only repository whose comments are accepted. */
  readonly repository: string;
  /** The only GitHub login whose comments can start builds. */
  readonly allowedLogin: string;
  /** The only issue whose comments can start builds. */
  readonly controlIssue: number;
}

/**
 * GitHub issue-comment webhook → this function's URL → edforge-deploy-runner,
 * plus an EventBridge rule on CodeBuild terminal state changes that posts a
 * sanitized completion comment back to the control issue. With the SSM switch
 * on, a reviewed merge (`pull_request` event) also starts the auto-deploy chain
 * (lambda/webhook/auto.ts).
 * The URL has no AWS auth because GitHub cannot sign requests for AWS; every
 * request must instead carry a valid X-Hub-Signature-256 made with the secret
 * in SSM, from the allowed login on the control issue (see lambda/webhook).
 */
export class DeployWebhookBridge extends Construct {
  public readonly fn: lambdaNodejs.NodejsFunction;
  public readonly url: lambda.FunctionUrl;
  public readonly completionRule: events.Rule;
  public readonly triggerUser: iam.User;

  constructor(scope: Construct, id: string, props: DeployWebhookBridgeProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);
    const secretParam = `/edforge/${props.profile}/runner/webhook-secret`;
    const tokenParam = `/edforge/${props.profile}/runner/github-token`;
    // on | retest | off (missing = off): the auto-deploy chain in lambda/webhook/auto.ts.
    const switchParam = `/edforge/${props.profile}/runner/auto-deploy`;
    const approvalsPrefix = `/edforge/${props.profile}/runner/approvals/`;
    const paramArn = (name: string) =>
      stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName: name.replace(/^\//, '') });

    const functionName = `edforge-deploy-runner-webhook-${props.profile}`;
    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    const role = new iam.Role(this, 'Role', {
      roleName: `edforge-deploy-runner-webhook-${props.profile}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
      }),
      description: 'Starts and reads edforge-deploy-runner builds for verified GitHub comments',
      inlinePolicies: {
        WebhookBridge: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'StartAndReadRunnerBuilds',
              actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'codebuild:ListBuildsForProject'],
              resources: [props.projectArn],
            }),
            new iam.PolicyStatement({
              sid: 'ReadWebhookSecrets',
              actions: ['ssm:GetParameter'],
              resources: [paramArn(secretParam), paramArn(tokenParam), paramArn(switchParam)],
            }),
            new iam.PolicyStatement({
              // Owner approvals for agent runs (DR-059): the signed webhook writes one record per diff build id.
              sid: 'ReadWriteOwnerApprovals',
              actions: ['ssm:GetParameter', 'ssm:PutParameter'],
              resources: [paramArn(approvalsPrefix) + '*'],
            }),
            new iam.PolicyStatement({
              // Last lines of a failed runner build, redacted and posted on the control issue (lambda/webhook/completion.ts).
              sid: 'ReadRunnerBuildLogs',
              actions: ['logs:GetLogEvents'],
              resources: [
                stack.formatArn({
                  service: 'logs',
                  resource: 'log-group',
                  resourceName: `/aws/codebuild/${props.projectName}:log-stream:*`,
                  arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
                }),
              ],
            }),
            new iam.PolicyStatement({
              sid: 'WriteOwnLogs',
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
            }),
            new iam.PolicyStatement({
              // Every parameter write except the approvals prefix stays denied.
              sid: 'ExplicitDenyParameterWritesOutsideApprovals',
              effect: iam.Effect.DENY,
              actions: ['ssm:PutParameter'],
              notResources: [paramArn(approvalsPrefix) + '*'],
            }),
            new iam.PolicyStatement({
              sid: 'ExplicitDenyDirectCustomerDataAccess',
              effect: iam.Effect.DENY,
              actions: [
                'dynamodb:*',
                'cognito-idp:*',
                'ssm:DeleteParameter',
                'ssm:DeleteParameters',
                'codebuild:UpdateProject',
                'codebuild:DeleteProject',
              ],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    this.fn = new lambdaNodejs.NodejsFunction(this, 'Function', {
      functionName,
      entry: path.join(__dirname, 'lambda', 'webhook', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 128,
      // The completion path reads up to 50 commits and their PR verdicts from GitHub.
      timeout: cdk.Duration.seconds(60),
      // Caps what a flood of requests to the public URL can cost.
      reservedConcurrentExecutions: 2,
      role: role.withoutPolicyUpdates(),
      logGroup,
      description: 'GitHub comment webhook for edforge-deploy-runner (HMAC-verified, single sender)',
      environment: {
        PROJECT_NAME: props.projectName,
        RUNNER_PROFILE: props.profile,
        REPOSITORY: props.repository,
        ALLOWED_LOGIN: props.allowedLogin,
        CONTROL_ISSUE: String(props.controlIssue),
        SECRET_PARAM: secretParam,
        TOKEN_PARAM: tokenParam,
        SWITCH_PARAM: switchParam,
        MAX_COMMENT_AGE_SECONDS: '300',
      },
      bundling: {
        minify: true,
        sourceMap: false,
        target: 'node22',
        // Provided by the Node 22 Lambda runtime.
        externalModules: ['@aws-sdk/*'],
      },
    });

    // Agents deploy on the owner's relayed approval by invoking this one function
    // (handleAgentTrigger). The user has no console access and no access key here:
    // the owner creates the key once in IAM and stores it as a project secret.
    this.triggerUser = new iam.User(this, 'AgentTriggerUser', {
      userName: `edforge-deploy-trigger-${props.profile}`,
    });
    new iam.ManagedPolicy(this, 'AgentTriggerPolicy', {
      managedPolicyName: `edforge-deploy-trigger-${props.profile}`,
      description: 'Invoke the deploy-runner webhook function (agent trigger) and nothing else',
      users: [this.triggerUser],
      statements: [
        new iam.PolicyStatement({
          sid: 'InvokeDeployTriggerOnly',
          actions: ['lambda:InvokeFunction'],
          resources: [this.fn.functionArn],
        }),
      ],
    });

    this.url = this.fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    this.completionRule = new events.Rule(this, 'BuildCompletionRule', {
      ruleName: `edforge-deploy-runner-completion-${props.profile}`,
      description: `Posts sanitized ${props.projectName} completion comments to the GitHub control issue`,
      eventPattern: {
        source: ['aws.codebuild'],
        detailType: ['CodeBuild Build State Change'],
        detail: {
          'project-name': [props.projectName],
          'build-status': ['SUCCEEDED', 'FAILED', 'STOPPED'],
        },
      },
      targets: [new eventsTargets.LambdaFunction(this.fn, { retryAttempts: 2 })],
    });

    new cdk.CfnOutput(scope, 'DeployTriggerUserName', {
      value: this.triggerUser.userName,
      description: 'IAM user for agent deploys: create one access key for it in IAM',
    });
    new cdk.CfnOutput(scope, 'DeployTriggerFunctionName', { value: this.fn.functionName });

    new cdk.CfnOutput(scope, 'DeployWebhookUrl', {
      value: this.url.url,
      description: 'Payload URL for the GitHub "Issue comments" webhook',
    });
  }
}
