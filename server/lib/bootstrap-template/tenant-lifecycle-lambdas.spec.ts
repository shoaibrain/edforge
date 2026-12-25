import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as sbt from '@cdklabs/sbt-aws';
import { TENANT_OFFBOARDING_FUNCTION_NAME, TenantLifecycleLambdas } from './tenant-lifecycle-lambdas';
import { DATA_EXPORT_STALE_MINUTES } from './lambda/tenant-lifecycle/offboarding-rules';

function synth() {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'LifecycleTest', { env: { account: '111111111111', region: 'us-east-2' } });
  const eventManager = new sbt.EventManager(stack, 'EventManager');
  new TenantLifecycleLambdas(stack, 'TenantLifecycle', {
    eventManager,
    tenantStackName: 'tenant-template-stack-basic',
    tenantApiUrl: 'https://api.example.com/prod',
    tableNames: { identity: 'edforge-identity-basic', academics: 'edforge-academics-basic', finance: 'edforge-finance-basic' },
    platformTable: { name: 'edforge-platform-basic', arn: 'arn:aws:dynamodb:us-east-2:111111111111:table/edforge-platform-basic' },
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

  it('listens for the two request events on the SBT bus with the control-plane source, and the school data-export request', () => {
    t.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-tenant-provisioner',
      EventPattern: { source: ['sbt.control.plane'], 'detail-type': ['sbt_aws_onboardingRequest'] },
    });
    t.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-tenant-deprovisioner',
      EventPattern: { source: ['sbt.control.plane'], 'detail-type': ['sbt_aws_offboardingRequest'] },
    });
    t.resourceCountIs('AWS::Events::Rule', 3);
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
    expect(lifecycleStatements.some((s) => s.Resource === '*')).toBe(false);
    const json = JSON.stringify(statements);
    expect(json).toContain('edforge-alerts-tenant-*');
    expect(json).toContain('edforge-provisioning-alerts');
    expect(json).toContain('stack/tenant-template-stack-basic/*');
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
    expect(list).toHaveLength(2);
    expect(list[0].Condition).toEqual({ StringLike: { 's3:prefix': ['tenants/*'] } });
    expect(list[1].Condition).toEqual({ StringLike: { 's3:prefix': ['tenant=*'] } });
    expect(JSON.stringify(list[1].Resource)).toMatch(/edforge-reports-staging-.*edforge-reports-archive-/);
    const del = has('s3:DeleteObjectVersion');
    expect(del).toHaveLength(2);
    expect(JSON.stringify(del[0].Resource)).toContain('/tenants/*');
    expect(JSON.stringify(del[1].Resource)).toContain('/tenant=*');
    expect(JSON.stringify(del[1].Resource)).not.toMatch(/\/\*"/);
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-tenant-deprovisioner',
      Timeout: 600,
      Environment: { Variables: Match.objectLike({ ANALYTICS_TABLE_NAME: 'edforge-analytics', USER_SESSION_EVENTS_TABLE_NAME: 'edforge-user-session-events' }) },
    });
  });

  type Stmt = { Action: string | string[]; Resource: unknown; Condition?: unknown };
  const roleStatements = (fnName: string): Stmt[] => {
    const roleRef = (named(fnName).Properties.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0];
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { Roles: Array<{ Ref: string }>; PolicyDocument: { Statement: Stmt[] } } }>;
    return policies.filter((p) => p.Properties.Roles.some((r) => r.Ref === roleRef)).flatMap((p) => p.Properties.PolicyDocument.Statement);
  };
  const actionsOf = (s: Stmt) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

  it('#1981: the deprovisioner also clears the documents bucket and reads the offboarding gate', () => {
    expect(named('edforge-tenant-deprovisioner').Properties.Environment.Variables.PLATFORM_TABLE_NAME).toBe('edforge-platform-basic');
    expect(JSON.stringify(named('edforge-tenant-deprovisioner').Properties.Environment.Variables.TENANT_OBJECT_BUCKETS)).toContain('edforge-documents-');
    const platform = roleStatements('edforge-tenant-deprovisioner').filter((s) => JSON.stringify(s.Resource).includes('edforge-platform-basic'));
    expect(platform.flatMap(actionsOf).sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem']);
  });

  it('the deprovisioner may name only key attributes in a service-table write, so it can delete but not put a row with data', () => {
    const policies = t.findResources('AWS::IAM::Policy');
    const statements = Object.values(policies).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const writes = statements.filter((st: any) => ([] as string[]).concat(st.Action).includes('dynamodb:BatchWriteItem')
      && JSON.stringify(st.Resource).includes('edforge-identity'));
    expect(writes).toHaveLength(1);
    expect(writes[0].Action).toBe('dynamodb:BatchWriteItem');
    expect(writes[0].Condition).toEqual({ 'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['tenantId', 'entityKey'] } });
    // Query projects other attributes, so it must never share the attributes condition.
    const queries = statements.filter((st: any) => ([] as string[]).concat(st.Action).includes('dynamodb:Query')
      && JSON.stringify(st.Resource).includes('edforge-identity'));
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) expect(JSON.stringify(q.Condition ?? {})).not.toContain('dynamodb:Attributes');
  });

  it('#1981: the offboarding function is triggered only by the school data-export rule, with the tenant id from the event', () => {
    const rules = Object.values(t.findResources('AWS::Events::Rule')) as Array<{ Properties: Record<string, any> }>;
    const rule = rules.find((r) => r.Properties.Name === 'edforge-tenant-data-export')!;
    expect(rule.Properties.EventPattern).toMatchObject({ source: ['edforge.identity-service'], 'detail-type': ['TenantDataExportRequested'] });
    expect(rule.Properties.EventPattern.account).toHaveLength(1);
    const target = rule.Properties.Targets[0];
    expect(target.InputTransformer.InputPathsMap).toEqual({ 'detail-tenantId': '$.detail.tenantId', 'detail-requestId': '$.detail.requestId', 'detail-requestedBy': '$.detail.requestedBy' });
    expect(target.InputTransformer.InputTemplate).toContain('"action":"school-export"');
    const permissions = Object.values(t.findResources('AWS::Lambda::Permission')) as Array<{ Properties: Record<string, any> }>;
    const offboardingPerms = permissions.filter((p) => JSON.stringify(p.Properties.FunctionName).includes('Offboarding'));
    expect(offboardingPerms).toHaveLength(1);
    expect(offboardingPerms[0].Properties.Principal).toBe('events.amazonaws.com');
  });

  it('#1981: platform-table access is bound to tenant-UUID partitions', () => {
    for (const fnName of ['edforge-tenant-offboarding', 'edforge-tenant-deprovisioner']) {
      const platform = roleStatements(fnName).filter((s) => JSON.stringify(s.Resource).includes('edforge-platform-basic'));
      const tenant = platform.filter((s) => !JSON.stringify(s.Condition).includes('DOC_VERIFY'));
      expect(tenant).toHaveLength(1);
      expect(tenant[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['????????-????-????-????-????????????'] } });
    }
  });

  it('#1858 B4: the deprovisioner may only delete DOC_VERIFY# rows outside the tenant partition; the offboarding function none', () => {
    const verify = (fnName: string) => roleStatements(fnName)
      .filter((s) => JSON.stringify(s.Resource).includes('edforge-platform-basic') && JSON.stringify(s.Condition).includes('DOC_VERIFY'));
    const deprov = verify('edforge-tenant-deprovisioner');
    expect(deprov).toHaveLength(1);
    expect(actionsOf(deprov[0])).toEqual(['dynamodb:DeleteItem']);
    expect(deprov[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['DOC_VERIFY#*'] } });
    expect(verify('edforge-tenant-offboarding')).toEqual([]);
  });

  it('#1981: the offboarding function has a narrow role', () => {
    const fn = named('edforge-tenant-offboarding');
    expect(fn.Properties.Runtime).toBe('nodejs22.x');
    expect(fn.Properties.Timeout).toBe(900);
    expect(fn.Properties.Environment.Variables).toMatchObject({ PLATFORM_TABLE_NAME: 'edforge-platform-basic', IDENTITY_TABLE_NAME: 'edforge-identity-basic' });

    const statements = roleStatements('edforge-tenant-offboarding');
    const actions = statements.flatMap(actionsOf);
    expect(actions).not.toEqual(expect.arrayContaining(['dynamodb:BatchWriteItem']));
    expect(actions.some((a) => /^(cognito-idp|events|kms|iam):/.test(a) || a === 's3:DeleteObjectVersion' || a === 'dynamodb:DeleteItem')).toBe(false);
    expect(statements.some((s) => s.Resource === '*')).toBe(false);

    const writes = statements.filter((s) => actionsOf(s).includes('s3:PutObject'));
    expect(writes).toHaveLength(1);
    const writeTargets = JSON.stringify(writes[0].Resource);
    expect(writeTargets).toContain('/tenants/*/offboarding-export/*');
    expect(writeTargets).toContain('/tenants/*/data-export/*');
    expect(writeTargets).not.toContain('edforge-documents-');

    const serviceWrites = statements.filter((s) => actionsOf(s).some((a) => a === 'dynamodb:PutItem'));
    expect(JSON.stringify(serviceWrites.map((s) => s.Resource))).not.toMatch(/edforge-(identity|academics|finance)-basic/);
    const list = statements.filter((s) => actionsOf(s).includes('s3:ListBucket'));
    expect(list[0].Condition).toEqual({ StringLike: { 's3:prefix': ['tenants/*'] } });
    const reads = statements.filter((s) => actionsOf(s).includes('s3:GetObject'));
    expect(JSON.stringify(reads[0].Resource)).toContain('/tenants/*/documents/*');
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
      platformTable: { name: 'edforge-platform-basic', arn: 'arn:aws:dynamodb:us-east-2:111111111111:table/edforge-platform-basic' },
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
    t.resourceCountIs('AWS::Events::Rule', 3);
  });

  it('listens for SignupApproved, reads only SIGNUP# rows, and writes only the provisioning claim', () => {
    const t = synthWithSignup(true);
    t.hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-signup-provisioner',
      EventPattern: { source: ['edforge.signup'], 'detail-type': ['SignupApproved'] },
    });
    const fn = (Object.values(t.findResources('AWS::Lambda::Function')) as Array<{ Properties: Record<string, any> }>).find(
      (f) => f.Properties.FunctionName === 'edforge-signup-provisioner',
    )!;
    const roleRef = fn.Properties.Role['Fn::GetAtt'][0];
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as Array<{ Properties: { Roles: Array<{ Ref: string }>; PolicyDocument: { Statement: Array<Record<string, any>> } } }>;
    const statements = policies.filter((p) => p.Properties.Roles.some((r) => r.Ref === roleRef)).flatMap((p) => p.Properties.PolicyDocument.Statement);
    const platformStatements = statements.filter((s) => JSON.stringify(s.Resource).includes('edforge-platform-basic'));
    expect(platformStatements.map((s) => s.Action)).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem']);
    expect(platformStatements[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SIGNUP#*'] } });
    expect(platformStatements[1].Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SIGNUP#*'] },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'provisionClaim', 'provisionClaimedAt'] },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    });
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
    t.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': [Match.stringLikeRegexp('SignupProvisionerDlq'), 'Arn'] } } },
    });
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

  it('keeps the export stale cutoff at least 5 minutes past the offboarding function timeout', () => {
    const fns = Object.values(synth().findResources('AWS::Lambda::Function')) as Array<{ Properties: Record<string, any> }>;
    const timeoutSeconds = fns.find((f) => f.Properties.FunctionName === TENANT_OFFBOARDING_FUNCTION_NAME)!.Properties.Timeout;
    expect(timeoutSeconds + 5 * 60).toBeLessThanOrEqual(DATA_EXPORT_STALE_MINUTES * 60);
  });
});
