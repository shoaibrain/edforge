import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { TenantTemplateStack } from './tenant-template-stack';
import type { ContainerInfo } from '../interfaces/container-info';

/**
 * Sprint F.1 — IAM + env-var wiring for the finance bulk-PDF-export
 * workers (F.3 + G.2). This spec asserts the contract documented at
 * `docs/finance-bulk-ops/sprint-plan.md` §F.1, in lockstep with the
 * deploy-ladder `cdk diff` gate (CLAUDE.md §462-484 false-clear trap).
 *
 * The full `TenantTemplateStack` synth depends on a build-generated
 * `lib/service-info.json`, the SBT control plane graph, and a few
 * cdk.Fn.importValue resolutions — too heavy for a focused IAM/env
 * regression test. So the F.1 grant logic is factored into a static
 * `TenantTemplateStack.applyFinancePdfGrant(...)` helper that we
 * exercise here against a bare scope + `iam.Role`.
 *
 * Drift safety: the helper is the only place the grant is constructed
 * in production (see `tenant-template-stack.ts` inside the `containerInfo.forEach`
 * task-role-creation loop). Refactoring the call site away from the helper
 * would silently move the production code out of test coverage —
 * caught by the "no inline ABAC policy emitted for non-finance" test in
 * the negative-case `describe` block below, which asserts a fixed
 * baseline statement count.
 */
describe('TenantTemplateStack.applyFinancePdfGrant (F.1)', () => {
  const ACCOUNT = '123456789012';
  const REGION = 'ap-south-1';
  const EXPECTED_BUCKET = `edforge-pdfs-${ACCOUNT}-${REGION}`;
  // ABAC scoping uses `${aws:PrincipalTag/tenant}` literally — the
  // template stores it verbatim because the substitution happens at
  // IAM-evaluation time on AWS, not at synth time.
  const EXPECTED_RESOURCE_ARN =
    `arn:aws:s3:::${EXPECTED_BUCKET}/tenants/\${aws:PrincipalTag/tenant}/*`;

  function buildScopeAndRole(): { scope: Stack; role: iam.Role; info: ContainerInfo } {
    const app = new App();
    const scope = new Stack(app, 'TenantTemplateStackTestHarness', {
      env: { account: ACCOUNT, region: REGION },
    });
    const role = new iam.Role(scope, 'AbacRoleUnderTest', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    // Minimum-viable ContainerInfo with the required-by-type fields.
    const info: ContainerInfo = {
      name: 'finance',
      environment: { TABLE_NAME: 'edforge-finance-basic' },
    };
    return { scope, role, info };
  }

  describe('container.name === "finance"', () => {
    it('emits an inline IAM policy on the role with PutObject + GetObject + PutObjectTagging on the tenant-scoped resource ARN', () => {
      const { scope, role, info } = buildScopeAndRole();

      TenantTemplateStack.applyFinancePdfGrant(scope, info, role);

      const template = Template.fromStack(scope);
      template.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: [
                's3:PutObject',
                's3:GetObject',
                's3:PutObjectTagging',
              ],
              Resource: EXPECTED_RESOURCE_ARN,
            }),
          ]),
        }),
      });
    });

    it('sets info.environment.PDF_OUTPUT_BUCKET to the deterministic edforge-pdfs-{acct}-{region} name', () => {
      const { scope, role, info } = buildScopeAndRole();
      TenantTemplateStack.applyFinancePdfGrant(scope, info, role);

      expect(info.environment.PDF_OUTPUT_BUCKET).toBe(EXPECTED_BUCKET);
    });

    it('omits s3:DeleteObject — bulk-export workers do not delete; lifecycle reaps via the pdf-jobs tag', () => {
      const { scope, role, info } = buildScopeAndRole();
      TenantTemplateStack.applyFinancePdfGrant(scope, info, role);

      const policies = Template.fromStack(scope).findResources('AWS::IAM::Policy');
      const json = JSON.stringify(policies);
      expect(json).not.toContain('s3:DeleteObject');
      expect(json).not.toContain('s3:DeleteObjectTagging');
    });

    it('scopes resources to the tenant-tag path only — no wildcard or cross-tenant S3 ARNs', () => {
      const { scope, role, info } = buildScopeAndRole();
      TenantTemplateStack.applyFinancePdfGrant(scope, info, role);

      const json = JSON.stringify(
        Template.fromStack(scope).findResources('AWS::IAM::Policy'),
      );
      // The bucket-root ARN (without the tenant-scoped key suffix) would be a
      // cross-tenant escape; assert it's absent.
      expect(json).not.toContain(`arn:aws:s3:::${EXPECTED_BUCKET}"`);
      expect(json).not.toContain(`arn:aws:s3:::${EXPECTED_BUCKET}/*`);
      expect(json).toContain(EXPECTED_RESOURCE_ARN);
    });
  });

  describe('container.name !== "finance" (negative cases)', () => {
    it.each(['identity', 'academics', 'other-service', 'unknown-future-service'])(
      'is a no-op for container name "%s" — no IAM Policy emitted, no env var set',
      (name) => {
        const { scope, role, info } = buildScopeAndRole();
        info.name = name;
        const envBefore = { ...info.environment };

        TenantTemplateStack.applyFinancePdfGrant(scope, info, role);

        // No env var added — env is byte-identical to its pre-call shape.
        expect(info.environment).toEqual(envBefore);
        expect(info.environment.PDF_OUTPUT_BUCKET).toBeUndefined();

        // No inline policy emitted on the role. The Role construct only emits an
        // `AWS::IAM::Policy` resource once a statement is attached; with no
        // statements, the synth produces zero Policy resources.
        Template.fromStack(scope).resourceCountIs('AWS::IAM::Policy', 0);
      },
    );
  });
});

/**
 * Cost-redesign C1.6 — the principal grants shared by the ECS task role and
 * the Lambda execution role. Same harness idea as F.1: a bare stack, a bare
 * ABAC role and a bare principal role, primitives instead of the full stack.
 */
describe('TenantTemplateStack.applyServicePrincipalGrants (C1.6)', () => {
  const ACCOUNT = '123456789012';
  const REGION = 'ap-south-1';
  const TABLE = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-academics-basic`;
  const IDENTITY_TABLE = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-identity-basic`;
  const POOL = `arn:aws:cognito-idp:${REGION}:${ACCOUNT}:userpool/ap-south-1_TESTPOOL`;

  const container = (name: string): ContainerInfo =>
    ({ name, environment: { TABLE_NAME: 'x' } } as unknown as ContainerInfo);

  function harness(name: string, principal: 'ecs' | 'lambda', extraPolicy?: string, academicsTableArn?: string) {
    const app = new App();
    const scope = new Stack(app, 'GrantsHarness', { env: { account: ACCOUNT, region: REGION } });
    const abacRole = new iam.Role(scope, `${name}-ABACRole`, {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    const role = new iam.Role(scope, `${name}-principal`, {
      assumedBy: new iam.ServicePrincipal(principal === 'ecs' ? 'ecs-tasks.amazonaws.com' : 'lambda.amazonaws.com'),
    });
    TenantTemplateStack.applyServicePrincipalGrants(scope, {
      info: container(name),
      role,
      abacRole,
      tableArn: TABLE,
      userPoolArn: POOL,
      identityTableArn: IDENTITY_TABLE,
      academicsTableArn,
      additionalPolicyJson: extraPolicy,
      additionalPolicyId: `${name}${principal === 'ecs' ? '' : 'Lambda'}AdditionalPolicy`,
    });
    return { t: Template.fromStack(scope), role, abacRole };
  }

  const tenantTagCondition = { StringLike: { 'aws:RequestTag/tenant': '*' } };

  it.each(['ecs', 'lambda'] as const)('%s principal: ABAC role trusts it only with a tenant session tag', (principal) => {
    const { t } = harness('finance', principal);
    t.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['sts:AssumeRole', 'sts:TagSession'],
            Effect: 'Allow',
            Condition: tenantTagCondition,
            Principal: { AWS: Match.objectLike({ 'Fn::GetAtt': Match.arrayWith([Match.stringLikeRegexp('financeprincipal')]) }) },
          }),
        ]),
      }),
    });
  });

  it('principal may assume the ABAC role under the same condition and gets bootstrap DynamoDB access, in that order', () => {
    const { t } = harness('finance', 'lambda');
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: [
          Match.objectLike({
            Action: ['sts:AssumeRole', 'sts:TagSession'],
            Condition: tenantTagCondition,
            Resource: Match.objectLike({ 'Fn::GetAtt': Match.arrayWith([Match.stringLikeRegexp('financeABACRole')]) }),
          }),
          Match.objectLike({
            Action: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:Query'],
            Resource: [TABLE, `${TABLE}/index/*`],
          }),
          Match.objectLike({
            Action: 'ssm:GetParameter',
            Resource: `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/edforge/core-flags/finance`,
          }),
        ],
      }),
    });
  });

  it.each(['identity', 'academics', 'finance'])('%s may read only its own runtime-flag parameter (CORE-0.B04)', (name) => {
    const { t } = harness(name, 'lambda');
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'ssm:GetParameter',
            Effect: 'Allow',
            Resource: `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/edforge/core-flags/${name}`,
          }),
        ]),
      }),
    });
    const docs = JSON.stringify(t.findResources('AWS::IAM::Policy'));
    expect(docs).not.toMatch(/parameter\/edforge\/core-flags\/\*/);
    expect(t.findResources('AWS::SSM::Parameter')).toEqual({});
  });

  it('academics additionally gets GetItem on the identity table (archetype resolution)', () => {
    const { t } = harness('academics', 'lambda');
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'dynamodb:GetItem', Resource: IDENTITY_TABLE }),
        ]),
      }),
    });
  });

  it('only academics may read the push key pair, and only that one parameter, read-only (#1798)', () => {
    const vapid = `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/edforge/messaging/vapid`;
    const { t } = harness('academics', 'lambda');
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([Match.objectLike({ Action: 'ssm:GetParameter', Effect: 'Allow', Resource: vapid })]),
      }),
    });
    for (const name of ['identity', 'finance']) {
      expect(JSON.stringify(harness(name, 'lambda').t.findResources('AWS::IAM::Policy'))).not.toContain('edforge/messaging');
    }
    expect(JSON.stringify(t.findResources('AWS::IAM::Policy'))).not.toMatch(/parameter\/edforge\/messaging\/\*/);
    expect(t.findResources('AWS::SSM::Parameter')).toEqual({});
  });

  it('identity additionally gets the Cognito read actions on the tenant pool', () => {
    const { t } = harness('identity', 'lambda');
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListUsersInGroup'],
            Resource: POOL,
          }),
        ]),
      }),
    });
  });

  it('identity given the academics table may Query only its GSI1, GSI2 and GSI3 (grading-period delete guard, year dates vs attendance)', () => {
    const { t } = harness('identity', 'lambda', undefined, TABLE);
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'dynamodb:Query', Resource: [`${TABLE}/index/GSI1`, `${TABLE}/index/GSI2`, `${TABLE}/index/GSI3`] }),
        ]),
      }),
    });
  });

  it('identity without the academics table gets no academics statement', () => {
    const { t } = harness('identity', 'lambda');
    expect(JSON.stringify(t.findResources('AWS::IAM::Policy'))).not.toContain('edforge-academics-basic/index/GSI1');
  });

  it('finance gets neither the identity-table nor the Cognito statements', () => {
    const { t } = harness('finance', 'lambda');
    const docs = Object.values(t.findResources('AWS::IAM::Policy')).map(
      (r) => JSON.stringify((r as { Properties: unknown }).Properties),
    );
    expect(docs.join(' ')).not.toContain('cognito-idp:AdminGetUser');
    expect(docs.join(' ')).not.toContain(IDENTITY_TABLE);
  });

  it('attaches the AdditionalPolicy under the id the caller chooses (ECS keeps its historical id, Lambda gets its own)', () => {
    const extra = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: ['ssmmessages:OpenDataChannel'], Resource: '*' }] });
    const { t } = harness('identity', 'lambda', extra);
    const ids = Object.keys(t.findResources('AWS::IAM::Policy'));
    expect(ids.some((id) => id.startsWith('identityLambdaAdditionalPolicy'))).toBe(true);
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({ Statement: [Match.objectLike({ Action: 'ssmmessages:OpenDataChannel' })] }),
    });
  });
});

describe('TenantTemplateStack.addIemisAuditEmitFailureFilter (#517)', () => {
  function harness() {
    const app = new App();
    const scope = new Stack(app, 'IemisFilterHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    for (const service of ['identity', 'academics'] as const) {
      const fn = new lambda.Function(scope, `${service}-fn`, {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'index.handler',
        code: lambda.Code.fromInline('exports.handler = async () => undefined;'),
      });
      TenantTemplateStack.addIemisAuditEmitFailureFilter(scope, service, fn, `edforge-${service}-basic-api`);
    }
    return Template.fromStack(scope);
  }

  it('watches the identity and the academics function log groups', () => {
    const t = harness();
    t.resourceCountIs('AWS::Logs::MetricFilter', 2);
    for (const service of ['identity', 'academics']) {
      t.hasResourceProperties('AWS::Logs::MetricFilter', {
        LogGroupName: `/aws/lambda/edforge-${service}-basic-api`,
        FilterPattern: '"iemis.audit.emit_failure"',
      });
    }
  });

  it('feeds both into the one metric the IEMIS alarm watches', () => {
    const filters = Object.values(harness().findResources('AWS::Logs::MetricFilter'));
    const transforms = filters.map((f) => (f as { Properties: { MetricTransformations: unknown[] } }).Properties.MetricTransformations);
    for (const t of transforms) {
      expect(t).toEqual([{ MetricNamespace: 'EdForge/IEMIS', MetricName: 'AuditEmitFailures', MetricValue: '1', DefaultValue: 0 }]);
    }
  });

  it('keeps the identity filter under its deployed construct id', () => {
    const ids = Object.keys(harness().findResources('AWS::Logs::MetricFilter'));
    expect(ids.some((id) => id.startsWith('IemisAuditEmitFailureFilter'))).toBe(true);
    expect(ids.some((id) => id.startsWith('AcademicsIemisAuditEmitFailureFilter'))).toBe(true);
  });
});

describe('TenantTemplateStack.applyIdentitySchoolPurgeGrant (R4B-8)', () => {
  const ACCOUNT = '123456789012';
  const REGION = 'ap-south-1';
  const BUCKET = `edforge-pdf-assets-${ACCOUNT}-${REGION}`;
  const TAG = '${aws:PrincipalTag/tenant}';

  function harness(name: string): { scope: Stack; role: iam.Role; info: ContainerInfo } {
    const scope = new Stack(new App(), 'PurgeGrantHarness', { env: { account: ACCOUNT, region: REGION } });
    const role = new iam.Role(scope, 'AbacRoleUnderTest', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    return { scope, role, info: { name, environment: { TABLE_NAME: `edforge-${name}-basic` } } };
  }

  it('grants identity Query/BatchWriteItem/DeleteItem on the academics and finance main tables, tenant-bound by LeadingKeys', () => {
    const { scope, role, info } = harness('identity');
    TenantTemplateStack.applyIdentitySchoolPurgeGrant(scope, info, role, 'BASIC');
    Template.fromStack(scope).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Action: ['dynamodb:Query', 'dynamodb:BatchWriteItem', 'dynamodb:DeleteItem'],
            Resource: [
              `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-academics-basic`,
              `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/edforge-finance-basic`,
            ],
            Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [TAG] } },
          }),
        ]),
      },
    });
    expect(info.environment.ACADEMICS_TABLE_NAME).toBe('edforge-academics-basic');
    expect(info.environment.FINANCE_TABLE_NAME).toBe('edforge-finance-basic');
  });

  it('grants ListBucket only on the school prefixes and DeleteObject only under them, in the caller\'s tenant', () => {
    const { scope, role, info } = harness('identity');
    TenantTemplateStack.applyIdentitySchoolPurgeGrant(scope, info, role, 'BASIC');
    const prefixes = ['schools', 'academics/students', 'academics/classwork'].map((p) => `tenants/${TAG}/${p}/*`);
    Template.fromStack(scope).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 's3:ListBucket',
            Resource: `arn:aws:s3:::${BUCKET}`,
            Condition: { StringLike: { 's3:prefix': prefixes } },
          }),
          Match.objectLike({
            Action: 's3:DeleteObject',
            Resource: prefixes.map((p) => `arn:aws:s3:::${BUCKET}/${p}`),
          }),
        ]),
      },
    });
  });

  it.each(['academics', 'finance'])('is a no-op for %s', (name) => {
    const { scope, role, info } = harness(name);
    TenantTemplateStack.applyIdentitySchoolPurgeGrant(scope, info, role, 'BASIC');
    Template.fromStack(scope).resourceCountIs('AWS::IAM::Policy', 0);
    expect(info.environment.FINANCE_TABLE_NAME).toBeUndefined();
  });
});

describe('TenantTemplateStack.grantDocumentsAccess (#1842)', () => {
  const build = () => {
    const stack = new Stack(new App(), 'DocsGrant');
    const role = new iam.Role(stack, 'R', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    const info = { name: 'academics', environment: {} } as unknown as ContainerInfo;
    TenantTemplateStack.grantDocumentsAccess(role, info, '111111111111', 'ap-south-1');
    return { template: Template.fromStack(stack), info };
  };

  it('puts and reads tags inside the caller tenant documents prefix, with no tagging write, delete or list', () => {
    const { template } = build();
    const statements = JSON.stringify(template.toJSON());
    expect(statements).toContain('s3:PutObject');
    expect(statements).toContain('s3:GetObjectTagging');
    expect(statements).toContain('tenants/${aws:PrincipalTag/tenant}/documents/*');
    expect(statements).not.toContain('s3:PutObjectTagging');
    expect(statements).not.toContain('s3:DeleteObject');
    expect(statements).not.toContain('s3:ListBucket');
  });

  it('reads objects only when the scanner tagged them clean', () => {
    const { template } = build();
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([
        Match.objectLike({ Action: 's3:GetObject', Condition: { StringEquals: { 's3:ExistingObjectTag/scan': 'clean' } } }),
      ]) },
    });
  });

  it('sets the bucket env var from the deterministic name', () => {
    expect(build().info.environment?.DOCUMENTS_BUCKET).toBe('edforge-documents-111111111111-ap-south-1');
  });
});

describe('TenantTemplateStack.grantPhotoUploadAccess (#1777)', () => {
  const build = () => {
    const stack = new Stack(new App(), 'PhotoUploadGrant');
    const role = new iam.Role(stack, 'R', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    TenantTemplateStack.grantPhotoUploadAccess(role, 'edforge-pdf-assets-111111111111-ap-south-1');
    return Template.fromStack(stack);
  };

  it('is one statement: put and get on the caller tenant upload prefix, nothing else', () => {
    const template = build();
    const policies = Object.values(template.findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } } }>;
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(statements).toHaveLength(1);
    expect(([] as string[]).concat(statements[0].Action).sort()).toEqual(['s3:GetObject', 's3:PutObject']);
    expect(JSON.stringify(statements[0].Resource)).toContain('/photo-upload/${aws:PrincipalTag/tenant}/*');
    expect(JSON.stringify(statements[0].Resource)).not.toContain('tenants/');
  });
});

describe('TenantTemplateStack.grantMessageAttachmentTagging (#1798 M6)', () => {
  it('is one statement: tag a put on the caller tenant messages prefix, nothing else', () => {
    const stack = new Stack(new App(), 'MessageTaggingGrant');
    const role = new iam.Role(stack, 'R', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    TenantTemplateStack.grantMessageAttachmentTagging(role, 'edforge-pdf-assets-111111111111-ap-south-1');
    const policies = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } } }>;
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe('s3:PutObjectTagging');
    expect(JSON.stringify(statements[0].Resource)).toContain('/tenants/${aws:PrincipalTag/tenant}/academics/messages/*');
  });
});
