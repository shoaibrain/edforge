import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CognitoPostAuthTrigger } from './cognito-post-auth-trigger';

function synth(tenantAdminMfaRequiredFrom?: string) {
  const stack = new cdk.Stack(new cdk.App(), 'Host', { env: { account: '111111111111', region: 'us-east-2' } });
  const userPool = new cognito.UserPool(stack, 'Pool');
  new CognitoPostAuthTrigger(stack, 'Trigger', {
    userPool,
    eventBusName: 'bus',
    functionNameSuffix: 'basic',
    identityTableName: 'edforge-identity-basic',
    tenantAdminMfaRequiredFrom,
  });
  return { template: Template.fromStack(stack), poolId: stack.getLogicalId(userPool.node.defaultChild as cognito.CfnUserPool) };
}

describe('CognitoPostAuthTrigger — TenantAdmin MFA (CORE-9.B05)', () => {
  it('may read users in its own pool only, through a policy outside the function default policy', () => {
    const { template, poolId } = synth();
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [{ Sid: 'TenantAdminMfaLookup', Effect: 'Allow', Action: 'cognito-idp:AdminGetUser', Resource: { 'Fn::GetAtt': [poolId, 'Arn'] } }],
      },
    });
  });

  it('unset: the function gets no requirement date', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-cognito-post-auth-emitter-basic',
      Environment: { Variables: Match.objectEquals({ EVENT_BUS_NAME: 'bus', TABLE_NAME: 'edforge-identity-basic' }) },
    });
  });

  it('set: the function receives the date', () => {
    const { template } = synth('2027-01-15');
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-cognito-post-auth-emitter-basic',
      Environment: { Variables: Match.objectLike({ TENANT_ADMIN_MFA_REQUIRED_FROM: '2027-01-15' }) },
    });
  });

  it('stays the pool\'s post-authentication trigger', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      LambdaConfig: { PostAuthentication: Match.anyValue() },
    });
  });
});
