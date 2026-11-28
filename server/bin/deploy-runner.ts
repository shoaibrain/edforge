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

new DeployRunnerStack(app, 'edforge-deploy-runner', {
  profile,
  githubOwner,
  githubRepo,
  connectionArn,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description: `EdForge CodeBuild deploy runner (${profile})`,
});
