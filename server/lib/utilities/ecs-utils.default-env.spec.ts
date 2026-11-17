import { App, Stack } from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';
import { defaultServiceEnvironment } from './ecs-utils';

/**
 * C1.6 (review fix) — the ECS container definition and the service Lambda
 * read the region/account/Cognito defaults from one builder. Key order is
 * part of the container definition's CloudFormation output.
 */
describe('defaultServiceEnvironment', () => {
  it('returns the five defaults in the container-definition order', () => {
    const stack = new Stack(new App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
    const env = defaultServiceEnvironment(stack, {
      name: 'idp', details: { userPoolId: 'ap-south-1_POOL', appClientId: 'client123' },
    } as never);
    expect(Object.keys(env)).toEqual(['AWS_REGION', 'AWS_ACCOUNT_ID', 'COGNITO_USER_POOL_ID', 'COGNITO_CLIENT_ID', 'COGNITO_REGION']);
    expect(env.COGNITO_USER_POOL_ID).toBe('ap-south-1_POOL');
    expect(env.COGNITO_CLIENT_ID).toBe('client123');
    expect(env.AWS_REGION).toBe('ap-south-1');
  });

  it('CORE-10.B07: adds AUTH_CLAIM_CHECK only when the claim check is set', () => {
    const stack = new Stack(new App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
    const idp = { name: 'idp', details: { userPoolId: 'ap-south-1_POOL', appClientId: 'client123' } } as never;
    expect(defaultServiceEnvironment(stack, idp)).not.toHaveProperty('AUTH_CLAIM_CHECK');
    expect(defaultServiceEnvironment(stack, idp, 'enforce')).toMatchObject({ AUTH_CLAIM_CHECK: 'enforce' });
  });

  it('CORE-10.B07: every service function environment passes the stack\'s claim check', () => {
    const src = fs.readFileSync(path.join(__dirname, '../tenant-template/tenant-template-stack.ts'), 'utf8');
    const calls = src.match(/defaultServiceEnvironment\([^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toBe('defaultServiceEnvironment(this, identityProvider.identityDetails, props.authClaimCheck)');
  });
});
