import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sbt from '@cdklabs/sbt-aws';
import { ControlPlaneStack } from './control-plane-stack';
import { configureOperatorPool, parseOperatorMfa, type OperatorMfaMode } from './operator-pool';
import { StaticSiteDistro } from '../shared-infra/static-site-distro';

const ACCOUNT = '111111111111';
const newApp = () => new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });

function synth(mode?: OperatorMfaMode, account = ACCOUNT): Record<string, any> {
  const stack = new cdk.Stack(newApp(), 'S', { env: { account, region: 'us-east-1' } });
  const auth = new sbt.CognitoAuth(stack, 'CognitoAuth', { controlPlaneCallbackURL: 'https://admin.example.test' });
  if (mode) configureOperatorPool(auth, mode);
  return Template.fromStack(stack).toJSON().Resources;
}

const ofType = (resources: Record<string, any>, type: string) =>
  Object.entries(resources).filter(([, r]) => r.Type === type);

const userClient = (resources: Record<string, any>) =>
  ofType(resources, 'AWS::Cognito::UserPoolClient').find(([, r]) => !r.Properties.GenerateSecret)![1].Properties;

describe('configureOperatorPool', () => {
  it.each([
    ['optional', 'OPTIONAL'],
    ['required', 'ON'],
  ] as const)('sets an authenticator app as %s on the system-admin pool', (mode, expected) => {
    const [, pool] = ofType(synth(mode), 'AWS::Cognito::UserPool')[0];
    expect(pool.Properties).toMatchObject({ MfaConfiguration: expected, EnabledMfas: ['SOFTWARE_TOKEN_MFA'] });
  });

  it('limits the AdminWeb client to SRP and the authorization-code flow', () => {
    const client = userClient(synth('optional'));
    expect(client.AllowedOAuthFlows).toEqual(['code']);
    expect(client.ExplicitAuthFlows).toEqual(['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH']);
  });

  it('changes nothing else on the pool, its clients or any other resource', () => {
    const before = synth();
    const after = synth('required');
    const [poolId] = ofType(after, 'AWS::Cognito::UserPool')[0];
    delete after[poolId].Properties.MfaConfiguration;
    delete after[poolId].Properties.EnabledMfas;
    for (const resources of [before, after]) {
      delete userClient(resources).ExplicitAuthFlows;
      delete userClient(resources).AllowedOAuthFlows;
    }
    expect(after).toEqual(before);
  });

  it('leaves the local emulator account as SBT builds it', () => {
    expect(synth('required', '000000000000')).toEqual(synth(undefined, '000000000000'));
  });
});

describe('parseOperatorMfa', () => {
  it('defaults to optional', () => {
    expect(parseOperatorMfa(undefined)).toBe('optional');
    expect(parseOperatorMfa(' ')).toBe('optional');
    expect(parseOperatorMfa('required')).toBe('required');
  });

  it.each(['on', 'off', 'Required', 'true'])('refuses %s', (raw) => {
    expect(() => parseOperatorMfa(raw)).toThrow('CDK_PARAM_OPERATOR_MFA');
  });
});

describe('ControlPlaneStack operator pool', () => {
  it('applies the mode it is given', () => {
    const app = newApp();
    const env = { account: ACCOUNT, region: 'us-east-1' };
    const infra = new cdk.Stack(app, 'infra', { env });
    const accessLogsBucket = new s3.Bucket(infra, 'logs');
    const distro = new StaticSiteDistro(infra, 'admin', { allowedMethods: ['GET'], accessLogsBucket, env });
    const stack = new ControlPlaneStack(app, 'controlplane-stack', {
      env,
      systemAdminEmail: 'operator@example.test',
      operatorMfa: 'required',
      accessLogsBucket,
      distro,
      adminSiteUrl: 'https://admin.example.test',
      corsAllowedOrigins: 'https://app.example.test',
      tenantApiUrl: 'https://api.example.test',
    });
    const t = Template.fromStack(stack);
    t.hasResourceProperties('AWS::Cognito::UserPool', { MfaConfiguration: 'ON' });
    t.hasResourceProperties('AWS::Cognito::UserPoolClient', { AllowedOAuthFlows: ['code'] });
  }, 60000);
});
