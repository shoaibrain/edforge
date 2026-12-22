import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as sbt from '@cdklabs/sbt-aws';
import { TenantLifecycleLambdas } from './tenant-lifecycle-lambdas';

function synth() {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'LifecycleTest', { env: { account: '111111111111', region: 'us-east-2' } });
  const eventManager = new sbt.EventManager(stack, 'EventManager');
  new TenantLifecycleLambdas(stack, 'TenantLifecycle', {
    eventManager,
    tenantStackName: 'tenant-template-stack-basic',
    tenantApiUrl: 'https://api.example.com/prod',
    tableNames: { identity: 'edforge-identity-basic', academics: 'edforge-academics-basic', finance: 'edforge-finance-basic' },
  });
  return Template.fromStack(stack);
}

describe('TenantLifecycleLambdas — C7.1/C7.2', () => {
  const t = synth();
  const functions = Object.values(t.findResources('AWS::Lambda::Function')) as Array<{ Properties: Record<string, any> }>;
  const named = (n: string) => functions.find((f) => f.Properties.FunctionName === n)!;

  it('creates the provisioner and deprovisioner on nodejs22.x with the SBT event names from the event manager', () => {
    const prov = named('edforge-tenant-provisioner');
    const deprov = named('edforge-tenant-deprovisioner');
    expect(prov.Properties.Runtime).toBe('nodejs22.x');
    expect(deprov.Properties.Runtime).toBe('nodejs22.x');
    expect(prov.Properties.Environment.Variables).toMatchObject({
      EVENT_SOURCE: 'sbt.application.plane',
      SUCCESS_DETAIL_TYPE: 'sbt_aws_provisionSuccess',
      FAILURE_DETAIL_TYPE: 'sbt_aws_provisionFailure',
      TENANT_STACK_NAME: 'tenant-template-stack-basic',
      TENANT_API_URL: 'https://api.example.com/prod',
      TENANT_ALERT_TOPIC_PREFIX: 'edforge-alerts-tenant-',
    });
    expect(deprov.Properties.Environment.Variables).toMatchObject({
      SUCCESS_DETAIL_TYPE: 'sbt_aws_deprovisionSuccess',
      FAILURE_DETAIL_TYPE: 'sbt_aws_deprovisionFailure',
      IDENTITY_TABLE_NAME: 'edforge-identity-basic',
      ACADEMICS_TABLE_NAME: 'edforge-academics-basic',
      FINANCE_TABLE_NAME: 'edforge-finance-basic',
    });
    expect(deprov.Properties.Timeout).toBe(600);
  });

  it('listens for the two request events on the SBT bus with the control-plane source', () => {
    t.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-tenant-provisioner',
      EventPattern: { source: ['sbt.control.plane'], 'detail-type': ['sbt_aws_onboardingRequest'] },
    });
    t.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-tenant-deprovisioner',
      EventPattern: { source: ['sbt.control.plane'], 'detail-type': ['sbt_aws_offboardingRequest'] },
    });
    t.resourceCountIs('AWS::Events::Rule', 2);
  });

  it('grants each function only its own calls and never a wildcard resource', () => {
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } } }>;
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const actions = statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    expect(actions).toEqual(
      expect.arrayContaining([
        'events:PutEvents',
        'cloudformation:DescribeStacks',
        'sns:Publish',
        'cognito-idp:AdminCreateUser',
        'cognito-idp:AdminGetUser',
        'cognito-idp:CreateGroup',
        'cognito-idp:AdminAddUserToGroup',
        'sns:CreateTopic',
        'sns:Subscribe',
        'cognito-idp:ListUsersInGroup',
        'cognito-idp:AdminDeleteUser',
        'cognito-idp:DeleteGroup',
        'dynamodb:GetItem',
        'dynamodb:Query',
        'dynamodb:BatchWriteItem',
        'sns:DeleteTopic',
      ]),
    );
    expect(actions.some((a) => a.startsWith('codebuild:') || a.startsWith('kms:'))).toBe(false);
    // The CDK log-retention helper legitimately holds logs:* on '*'; none of the lifecycle grants may.
    const lifecycleStatements = statements.filter((s) => !(Array.isArray(s.Action) ? s.Action : [s.Action]).some((a) => a.startsWith('logs:')));
    expect(lifecycleStatements.length).toBeGreaterThan(5);
    const wildcard = lifecycleStatements.filter((s) => s.Resource === '*');
    expect(wildcard.map((s) => s.Action).sort()).toEqual(['cognito-idp:CreateUserPool', 'cognito-idp:ListUserPools', 'cognito-idp:ListUserPools']);
    expect(JSON.stringify(wildcard)).toContain('aws:RequestTag/edforge:tenantId');
    const json = JSON.stringify(statements);
    expect(json).toContain('edforge-alerts-tenant-*');
    expect(json).toContain('edforge-provisioning-alerts');
    expect(json).toContain('stack/tenant-template-stack-basic/*');
  });

  it('#1785: the user-migration trigger may only read users and pools, and only Cognito in this account may invoke it', () => {
    const fn = named('edforge-tenant-user-migration');
    expect(fn.Properties.Timeout).toBe(5);
    const perms = Object.values(t.findResources('AWS::Lambda::Permission')) as Array<{ Properties: Record<string, any> }>;
    const invoke = perms.filter((p) => p.Properties.Principal === 'cognito-idp.amazonaws.com');
    expect(invoke).toHaveLength(1);
    expect(invoke[0].Properties.SourceAccount).toBe('111111111111');
    expect(JSON.stringify(invoke[0].Properties.SourceArn)).toContain('userpool/*');
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { Roles: unknown; PolicyDocument: { Statement: Array<{ Action: string | string[] }> } } }>;
    const mine = policies.filter((p) => JSON.stringify(p.Properties.Roles).includes('UserMigration'));
    const actions = mine.flatMap((p) => p.Properties.PolicyDocument.Statement.flatMap((st) => (Array.isArray(st.Action) ? st.Action : [st.Action])));
    expect(actions.sort()).toEqual(['cloudformation:DescribeStacks', 'cognito-idp:AdminGetUser', 'cognito-idp:DescribeUserPool']);
  });

  it('#1785: a pool per tenant is off by default and its grants stay on the tenant-idp parameters and user pools', () => {
    expect(named('edforge-tenant-provisioner').Properties.Environment.Variables.POOL_PER_TENANT).toBe('false');
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } } }>;
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const grants = (action: string) => statements.filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes(action));
    for (const action of ['ssm:PutParameter', 'ssm:DeleteParameter']) {
      expect(grants(action)).toHaveLength(1);
      const resource = JSON.stringify(grants(action)[0].Resource);
      expect(resource).toContain('parameter/edforge/tenant-idp/pool-*');
      // The shared pool publishes /edforge/tenant-idp/tenant-template-stack-basic; the lifecycle roles must not reach it.
      expect(resource).not.toContain('tenant-idp/tenant-');
    }
    for (const action of ['cognito-idp:DeleteUserPool', 'cognito-idp:SetUserPoolMfaConfig', 'cognito-idp:CreateUserPoolClient']) {
      expect(grants(action)).toHaveLength(1);
      const grant = grants(action)[0] as { Resource: unknown; Condition?: unknown };
      expect(JSON.stringify(grant.Resource)).toContain('userpool/*');
      expect(grant.Condition).toEqual({ Null: { 'aws:ResourceTag/edforge:tenantId': 'false' } });
    }
  });

  it('CORE-13.B06: the deprovisioner may clear residue — claim users, analytics rows and tenant objects only', () => {
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown; Condition?: unknown }> } } }>;
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const has = (action: string) => statements.filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes(action));
    expect(has('cognito-idp:ListUsers')).toHaveLength(1);
    const json = JSON.stringify(statements);
    expect(json).toContain('table/edforge-analytics');
    expect(json).toContain('table/edforge-user-session-events');
    const list = has('s3:ListBucketVersions');
    expect(list).toHaveLength(1);
    expect(list[0].Condition).toEqual({ StringLike: { 's3:prefix': ['tenants/*'] } });
    const del = has('s3:DeleteObjectVersion');
    expect(JSON.stringify(del[0].Resource)).toContain('/tenants/*');
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-tenant-deprovisioner',
      Timeout: 600,
      Environment: { Variables: Match.objectLike({ ANALYTICS_TABLE_NAME: 'edforge-analytics', USER_SESSION_EVENTS_TABLE_NAME: 'edforge-user-session-events' }) },
    });
  });

  it('sets the failure retry policy on both rule targets', () => {
    t.hasResourceProperties('AWS::Events::Rule', {
      Targets: Match.arrayWith([Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 900 } })]),
    });
  });
});

describe('TenantLifecycleLambdas — sign-up provisioner', () => {
  function synthWithSignup(withSignup: boolean) {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'SignupTest', { env: { account: '111111111111', region: 'us-east-2' } });
    const eventManager = new sbt.EventManager(stack, 'EventManager');
    new TenantLifecycleLambdas(stack, 'TenantLifecycle', {
      eventManager,
      tenantStackName: 'tenant-template-stack-basic',
      tenantApiUrl: 'https://api.example.com/prod',
      tableNames: { identity: 'i', academics: 'a', finance: 'f' },
      signup: withSignup
        ? {
            platformTableName: 'edforge-platform-basic',
            platformTableArn: 'arn:aws:dynamodb:us-east-2:111111111111:table/edforge-platform-basic',
            controlPlaneApiUrl: 'https://cp.example.com/prod',
            tokenEndpoint: 'https://auth.example.com/oauth2/token',
            machineClientId: 'machine-client',
            machineUserPoolId: 'us-east-2_TestPool1',
            machineClientScope: 'tenants/write',
          }
        : undefined,
    });
    return Template.fromStack(stack);
  }

  it('adds nothing when the sign-up props are absent', () => {
    const t = synthWithSignup(false);
    t.resourceCountIs('AWS::SecretsManager::Secret', 0);
    t.resourceCountIs('AWS::Events::Rule', 2);
  });

  it('listens for SignupApproved, reads only SIGNUP# rows, and never writes the platform table', () => {
    const t = synthWithSignup(true);
    t.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-signup-provisioner',
      EventPattern: { source: ['edforge.signup'], 'detail-type': ['SignupApproved'] },
    });
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<Record<string, any>> } } }>;
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const platformStatements = statements.filter((s) => JSON.stringify(s.Resource).includes('edforge-platform-basic'));
    expect(platformStatements).toHaveLength(1);
    expect(platformStatements[0].Action).toBe('dynamodb:GetItem');
    expect(platformStatements[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SIGNUP#*'] } });
  });

  it('stores no copy of the machine client secret and reads it from its own user pool only', () => {
    const t = synthWithSignup(true);
    t.resourceCountIs('AWS::SecretsManager::Secret', 0);
    const fn = (Object.values(t.findResources('AWS::Lambda::Function')) as Array<{ Properties: Record<string, any> }>).find(
      (f) => f.Properties.FunctionName === 'edforge-signup-provisioner',
    )!;
    expect(fn.Properties.Environment.Variables.MACHINE_USER_POOL_ID).toBe('us-east-2_TestPool1');
    expect(fn.Properties.Environment.Variables.MACHINE_CLIENT_SCOPE).toBe('tenants/write');
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<Record<string, any>> } } }>;
    const describe = policies.flatMap((p) => p.Properties.PolicyDocument.Statement).filter((s) => s.Action === 'cognito-idp:DescribeUserPoolClient');
    expect(describe).toHaveLength(1);
    expect(JSON.stringify(describe[0].Resource)).toContain('userpool/us-east-2_TestPool1');
  });

  it('parks events that outlive their retries in a DLQ (no alarm of its own), and lets the role put only its refusal event', () => {
    const t = synthWithSignup(true);
    t.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'edforge-signup-provisioner-dlq' });
    t.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    t.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-signup-provisioner',
      Targets: Match.arrayWith([Match.objectLike({ DeadLetterConfig: Match.anyValue(), RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 900 } })]),
    });
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<Record<string, any>> } } }>;
    const putEvents = policies.flatMap((p) => p.Properties.PolicyDocument.Statement).filter((s) => s.Action === 'events:PutEvents' && s.Condition);
    expect(putEvents).toHaveLength(1);
    expect(putEvents[0].Condition).toEqual({ StringEquals: { 'events:source': 'edforge.signup', 'events:detail-type': 'SignupProvisionRefused' } });
  });
});
