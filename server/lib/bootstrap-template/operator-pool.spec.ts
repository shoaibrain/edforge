import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as sbt from '@cdklabs/sbt-aws';
import { hardenOperatorPool } from './operator-pool';

function synth(harden: boolean): Template {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new cdk.Stack(app, 'S', { env: { account: '111111111111', region: 'us-east-1' } });
  const auth = new sbt.CognitoAuth(stack, 'CognitoAuth', { controlPlaneCallbackURL: 'https://admin.example.test' });
  if (harden) hardenOperatorPool(auth);
  return Template.fromStack(stack);
}

describe('hardenOperatorPool (#1788)', () => {
  it('requires TOTP on the system-admin pool', () => {
    synth(true).hasResourceProperties('AWS::Cognito::UserPool', {
      MfaConfiguration: 'ON',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
    });
  });

  it('limits the AdminWeb client to SRP and the authorization-code flow', () => {
    const t = synth(true);
    t.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AllowedOAuthFlows: ['code'],
      ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
    });
    const clients = t.findResources('AWS::Cognito::UserPoolClient');
    for (const c of Object.values(clients)) {
      expect(c.Properties.ExplicitAuthFlows ?? []).not.toContain('ALLOW_USER_PASSWORD_AUTH');
      expect(c.Properties.AllowedOAuthFlows ?? []).not.toContain('implicit');
    }
  });

  it('leaves the machine client on client credentials', () => {
    synth(true).hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AllowedOAuthFlows: ['client_credentials'],
      GenerateSecret: true,
    });
  });

  it('changes nothing but those properties', () => {
    const before = synth(false).toJSON().Resources;
    const after = synth(true).toJSON().Resources;
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    const pool = Object.keys(after).find((k) => after[k].Type === 'AWS::Cognito::UserPool')!;
    const { MfaConfiguration, EnabledMfas, ...rest } = after[pool].Properties;
    expect([MfaConfiguration, EnabledMfas]).toEqual(['ON', ['SOFTWARE_TOKEN_MFA']]);
    expect(rest).toEqual(before[pool].Properties);
  });
});
