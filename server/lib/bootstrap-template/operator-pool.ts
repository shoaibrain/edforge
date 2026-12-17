import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as sbt from '@cdklabs/sbt-aws';

// #1788: SBT 0.9.1's CognitoAuth leaves the system-admin pool without MFA and
// its AdminWeb client open to password and implicit sign-in. AdminWeb signs in
// with the authorization-code flow through the hosted UI, which asks a user
// with no TOTP device to set one up at the next sign-in.
export function hardenOperatorPool(auth: sbt.CognitoAuth): void {
  const pool = auth.userPool.node.defaultChild as cognito.CfnUserPool;
  pool.mfaConfiguration = 'ON';
  pool.enabledMfas = ['SOFTWARE_TOKEN_MFA'];

  const userClient = auth.node.findChild('UserPoolUserClient').node.defaultChild as cognito.CfnUserPoolClient;
  userClient.explicitAuthFlows = ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'];
  userClient.allowedOAuthFlows = ['code'];
}
