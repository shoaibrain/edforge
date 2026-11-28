import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export const DEPLOY_RUNNER_PROJECT_NAME = 'edforge-deploy-runner';

export interface DeployRunnerStackProps extends cdk.StackProps {
  readonly profile: string;
  readonly githubOwner: string;
  readonly githubRepo: string;
  readonly connectionArn: string;
}

export class DeployRunnerStack extends cdk.Stack {
  public readonly project: codebuild.Project;

  constructor(scope: Construct, id: string, props: DeployRunnerStackProps) {
    super(scope, id, props);

    if (!/^[a-z][a-z0-9-]{1,31}$/.test(props.profile)) {
      throw new Error(`deploy-runner: invalid profile "${props.profile}"`);
    }

    const account = cdk.Stack.of(this).account;
    const partition = cdk.Stack.of(this).partition;
    const projectArn = cdk.Stack.of(this).formatArn({
      service: 'codebuild',
      resource: 'project',
      resourceName: DEPLOY_RUNNER_PROJECT_NAME,
    });

    const role = new iam.Role(this, 'DeployRunnerRole', {
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      description: 'EdForge CodeBuild deploy runner: CDK bootstrap roles + profile-scoped CDK parameters only',
      maxSessionDuration: cdk.Duration.hours(2),
      inlinePolicies: {
        DeployRunner: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'AssumeCdkBootstrapRolesOnly',
              actions: ['sts:AssumeRole'],
              resources: ['deploy', 'file-publishing', 'image-publishing', 'lookup'].map(
                (kind) => `arn:${partition}:iam::${account}:role/cdk-*-${kind}-role-*`,
              ),
            }),
            new iam.PolicyStatement({
              sid: 'ReadProfileCdkParameters',
              actions: ['ssm:GetParameter', 'ssm:GetParameters'],
              resources: [
                `arn:${partition}:ssm:*:${account}:parameter/cdk-bootstrap/*`,
                `arn:${partition}:ssm:*:${account}:parameter/edforge/${props.profile}/cdk/*`,
              ],
            }),
            new iam.PolicyStatement({
              sid: 'CloudFormationReadDuringDeploy',
              actions: [
                'cloudformation:DescribeStacks',
                'cloudformation:DescribeStackEvents',
                'cloudformation:DescribeStackResources',
                'cloudformation:GetTemplate',
              ],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              sid: 'ReadOwnBuildsForDiffFirstGate',
              actions: ['codebuild:BatchGetBuilds'],
              resources: [projectArn],
            }),
            new iam.PolicyStatement({
              sid: 'UseGitHubConnection',
              actions: [
                'codeconnections:UseConnection',
                'codeconnections:GetConnectionToken',
                'codestar-connections:UseConnection',
                'codestar-connections:GetConnectionToken',
              ],
              resources: [props.connectionArn],
            }),
            new iam.PolicyStatement({
              sid: 'ExplicitDenyDirectCustomerDataAccess',
              effect: iam.Effect.DENY,
              actions: [
                'dynamodb:GetItem',
                'dynamodb:BatchGetItem',
                'dynamodb:Query',
                'dynamodb:Scan',
                'dynamodb:PutItem',
                'dynamodb:UpdateItem',
                'dynamodb:DeleteItem',
                'cognito-idp:Admin*',
                'cognito-idp:ListUsers',
                'ssm:PutParameter',
                'ssm:DeleteParameter',
                'ssm:DeleteParameters',
              ],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    const logGroup = new logs.LogGroup(this, 'DeployRunnerLogs', {
      logGroupName: `/aws/codebuild/${DEPLOY_RUNNER_PROJECT_NAME}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.project = new codebuild.Project(this, 'DeployRunner', {
      projectName: DEPLOY_RUNNER_PROJECT_NAME,
      description: 'Manual-start EdForge CDK diff/deploy via scripts/deploy.sh (no webhook)',
      role,
      source: codebuild.Source.gitHub({
        owner: props.githubOwner,
        repo: props.githubRepo,
        webhook: false,
        reportBuildStatus: false,
        cloneDepth: 1,
      }),
      buildSpec: codebuild.BuildSpec.fromSourceFilename('buildspec-deploy.yml'),
      environment: {
        buildImage: codebuild.LinuxBuildImage.AMAZON_LINUX_2023_5,
        computeType: codebuild.ComputeType.MEDIUM,
        privileged: true,
        environmentVariables: {
          RUNNER_PROFILE: { value: props.profile },
          RUNNER_PROJECT_NAME: { value: DEPLOY_RUNNER_PROJECT_NAME },
        },
      },
      concurrentBuildLimit: 1,
      timeout: cdk.Duration.minutes(90),
      queuedTimeout: cdk.Duration.minutes(30),
      logging: { cloudWatch: { logGroup } },
    });

    const cfnProject = this.project.node.defaultChild as codebuild.CfnProject;
    cfnProject.addPropertyOverride('Source.Auth', {
      Type: 'CODECONNECTIONS',
      Resource: props.connectionArn,
    });

    new cdk.CfnOutput(this, 'DeployRunnerProjectName', { value: this.project.projectName });
  }
}
