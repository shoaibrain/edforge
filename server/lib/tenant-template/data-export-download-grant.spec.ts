import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { TenantTemplateStack } from './tenant-template-stack';
import type { ContainerInfo } from '../interfaces/container-info';

/** #1981 sibling — identity may sign download links for its own tenant's data-export archives, nothing else. */
describe('TenantTemplateStack.applyDataExportDownloadGrant', () => {
  function build(name: string) {
    const scope = new Stack(new App(), 'DataExportGrantHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const role = new iam.Role(scope, 'AbacRoleUnderTest', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    const info: ContainerInfo = { name, environment: { TABLE_NAME: `edforge-${name}-basic` } };
    TenantTemplateStack.applyDataExportDownloadGrant(scope, info, role);
    const policies = Object.values(Template.fromStack(scope).findResources('AWS::IAM::Policy')) as Array<{
      Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } };
    }>;
    return { info, statements: policies.flatMap((p) => p.Properties.PolicyDocument.Statement) };
  }

  it('identity: GetObject only, under the session tenant data-export prefix of the pdfs bucket', () => {
    const { info, statements } = build('identity');
    expect(statements).toEqual([{
      Effect: 'Allow',
      Action: 's3:GetObject',
      Resource: 'arn:aws:s3:::edforge-pdfs-123456789012-ap-south-1/tenants/${aws:PrincipalTag/tenant}/data-export/*',
    }]);
    expect(info.environment.DATA_EXPORT_BUCKET).toBe('edforge-pdfs-123456789012-ap-south-1');
  });

  it.each(['academics', 'finance'])('%s: nothing', (name) => {
    const { info, statements } = build(name);
    expect(statements).toHaveLength(0);
    expect(info.environment.DATA_EXPORT_BUCKET).toBeUndefined();
  });
});
