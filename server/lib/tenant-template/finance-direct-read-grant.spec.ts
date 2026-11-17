import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { TenantTemplateStack } from './tenant-template-stack';
import type { ContainerInfo } from '../interfaces/container-info';

/**
 * CORE-3.B07/3.B08 — finance reads identity's academic-year rows and academics'
 * enrollment rows through its ABAC
 * (TVM) role instead of the /internal/* route. The grant is the cross-service
 * IAM change the deploy diff must show (CLAUDE.md "Cross-service DDB access
 * needs an IAM grant"): read-only, main table only, and tenant-bound by
 * dynamodb:LeadingKeys.
 */
describe('TenantTemplateStack.applyFinanceDirectReadGrant (CORE-3.B07/3.B08)', () => {
  const ACCOUNT = '123456789012';
  const REGION = 'ap-south-1';
  const IDENTITY_TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-identity-basic`;
  const ACADEMICS_TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-academics-basic`;
  const TENANT_BOUND = { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] } };

  function build(name: string) {
    const scope = new Stack(new App(), 'DirectReadHarness', { env: { account: ACCOUNT, region: REGION } });
    const role = new iam.Role(scope, 'AbacRoleUnderTest', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    const info: ContainerInfo = {
      name,
      image: 'placeholder',
      memoryLimitMiB: 512,
      cpu: 256,
      containerPort: 3010,
      portMappings: [],
      environment: { TABLE_NAME: `edforge-${name}-basic` },
    };
    TenantTemplateStack.applyFinanceDirectReadGrant(scope, info, role, 'BASIC');
    return { scope, info };
  }

  it('finance: Query on the identity table, limited to the session tenant by LeadingKeys', () => {
    const { scope } = build('finance');
    Template.fromStack(scope).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          {
            Effect: 'Allow',
            Action: 'dynamodb:Query',
            Resource: IDENTITY_TABLE_ARN,
            Condition: TENANT_BOUND,
          },
        ]),
      }),
    });
  });

  it('finance: GetItem and Query on the academics table, limited the same way', () => {
    const { scope } = build('finance');
    Template.fromStack(scope).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          { Effect: 'Allow', Action: ['dynamodb:GetItem', 'dynamodb:Query'], Resource: ACADEMICS_TABLE_ARN, Condition: TENANT_BOUND },
        ]),
      }),
    });
  });

  it('finance: no write action, no index, no unconditioned statement', () => {
    const { scope } = build('finance');
    const statements = Object.values(Template.fromStack(scope).findResources('AWS::IAM::Policy'))
      .flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: Array<Record<string, unknown>> } } }).Properties.PolicyDocument.Statement);
    expect(statements).toHaveLength(2);
    for (const s of statements) {
      const actions = ([] as string[]).concat(s.Action as string | string[]);
      expect(actions.every((a) => a === 'dynamodb:Query' || a === 'dynamodb:GetItem')).toBe(true);
      expect(JSON.stringify(s.Resource)).not.toContain('/index/');
      expect(s.Condition).toBeDefined();
    }
  });

  it('finance: the function learns the table names from IDENTITY_TABLE_NAME and ACADEMICS_TABLE_NAME', () => {
    const { info } = build('finance');
    expect(info.environment.IDENTITY_TABLE_NAME).toBe('edforge-identity-basic');
    expect(info.environment.ACADEMICS_TABLE_NAME).toBe('edforge-academics-basic');
  });

  it.each(['identity', 'academics'])('%s: nothing is granted or set', (name) => {
    const { scope, info } = build(name);
    Template.fromStack(scope).resourceCountIs('AWS::IAM::Policy', 0);
    expect(info.environment.IDENTITY_TABLE_NAME).toBeUndefined();
    expect(info.environment.ACADEMICS_TABLE_NAME).toBeUndefined();
  });
});
