import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as sbt from '@cdklabs/sbt-aws';

export type OperatorMfaMode = 'optional' | 'required';

// Real AWS never uses this account id; the local emulator (scripts/floci) does.
const EMULATOR_ACCOUNT_ID = '000000000000';

export function parseOperatorMfa(raw: string | undefined): OperatorMfaMode {
  const value = raw?.trim() || 'optional';
  if (value !== 'optional' && value !== 'required') {
    throw new Error(`CDK_PARAM_OPERATOR_MFA must be optional or required (got ${raw})`);
  }
  return value;
}

// Sign-in settings of the SBT system-admin pool and its AdminWeb client.
// Cognito asks a user to set up an authenticator only when MFA is required, so
// enrol with scripts/operator/enroll-totp.sh while the mode is optional.
export function configureOperatorPool(auth: sbt.CognitoAuth, mode: OperatorMfaMode): void {
  if (cdk.Stack.of(auth).account === EMULATOR_ACCOUNT_ID) return;

  const pool = auth.userPool.node.defaultChild as cognito.CfnUserPool;
  pool.mfaConfiguration = mode === 'required' ? 'ON' : 'OPTIONAL';
  pool.enabledMfas = ['SOFTWARE_TOKEN_MFA'];

  const userClient = auth.node.findChild('UserPoolUserClient').node.defaultChild as cognito.CfnUserPoolClient;
  userClient.explicitAuthFlows = ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'];
  userClient.allowedOAuthFlows = ['code'];
}
