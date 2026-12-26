#!/usr/bin/env node
// Standalone CDK app for the CodeBuild deploy runner. Kept out of
// ecs-saas-ref-template.ts so it synthesizes without Lambda bundles or Docker.
// Deployed with: ./scripts/deploy.sh edforge-deploy-runner <profile>
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { DeployRunnerStack } from '../lib/deploy-runner/deploy-runner-stack';

const app = new cdk.App();

// Same precedence as ecs-saas-ref-template.ts: shell > .env.<profile> > .env.
const envName =
  app.node.tryGetContext('profile') ??
  process.env.CDK_PARAM_DEPLOY_RUNNER_PROFILE ??
  process.env.EDFORGE_ENV ??
  process.env.AWS_PROFILE;
const serverDir = path.resolve(__dirname, '..');
if (envName) {
  dotenv.config({ path: path.join(serverDir, `.env.${envName}`) });
}
dotenv.config({ path: path.join(serverDir, '.env') });

function required(contextKey: string, envKey: string): string {
  const value = app.node.tryGetContext(contextKey) ?? process.env[envKey];
  if (!value) {
    throw new Error(`deploy-runner: set -c ${contextKey}=... or ${envKey}`);
  }
  return String(value);
}

if (!envName) {
  throw new Error('deploy-runner: set -c profile=... or CDK_PARAM_DEPLOY_RUNNER_PROFILE');
}
const profile = String(envName);
const connectionArn = required('connectionArn', 'CDK_PARAM_DEPLOY_RUNNER_CONNECTION_ARN');
const [githubOwner, githubRepo] = (
  app.node.tryGetContext('githubRepo') ?? process.env.CDK_PARAM_DEPLOY_RUNNER_GITHUB_REPO ?? 'shoaibrain/edforge'
).split('/');

// Off by default so a fresh account always creates the role first; see
// DeployRunnerStackProps.projectEnabled.
const projectFlag = String(
  app.node.tryGetContext('runnerProject') ?? process.env.CDK_PARAM_DEPLOY_RUNNER_PROJECT ?? 'false',
).toLowerCase();
if (projectFlag !== 'true' && projectFlag !== 'false') {
  throw new Error('deploy-runner: runnerProject / CDK_PARAM_DEPLOY_RUNNER_PROJECT must be true or false');
}
const operatorUserNames = String(
  app.node.tryGetContext('operatorUsers') ?? process.env.CDK_PARAM_DEPLOY_RUNNER_OPERATOR_USERS ?? '',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const webhookFlag = String(
  app.node.tryGetContext('runnerWebhook') ?? process.env.CDK_PARAM_DEPLOY_RUNNER_WEBHOOK ?? 'false',
).toLowerCase();
if (webhookFlag !== 'true' && webhookFlag !== 'false') {
  throw new Error('deploy-runner: runnerWebhook / CDK_PARAM_DEPLOY_RUNNER_WEBHOOK must be true or false');
}
const controlIssue = Number(
  app.node.tryGetContext('controlIssue') ?? process.env.CDK_PARAM_DEPLOY_RUNNER_CONTROL_ISSUE ?? '1576',
);
if (!Number.isInteger(controlIssue) || controlIssue <= 0) {
  throw new Error('deploy-runner: controlIssue / CDK_PARAM_DEPLOY_RUNNER_CONTROL_ISSUE must be an issue number');
}

// #2394 — comma list of internal test tenant ids the reset project may write. Unset: no reset project.
const testResetTenantIds = String(
  app.node.tryGetContext('testResetTenants') ?? process.env.CDK_PARAM_TEST_RESET_TENANTS ?? '',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

new DeployRunnerStack(app, 'edforge-deploy-runner', {
  profile,
  githubOwner,
  githubRepo,
  connectionArn,
  projectEnabled: projectFlag === 'true',
  operatorUserNames,
  testResetTenantIds,
  webhook: {
    enabled: webhookFlag === 'true',
    allowedLogin: String(
      app.node.tryGetContext('webhookLogin') ?? process.env.CDK_PARAM_DEPLOY_RUNNER_WEBHOOK_LOGIN ?? githubOwner,
    ),
    controlIssue,
  },
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description: `EdForge CodeBuild deploy runner (${profile})`,
});
