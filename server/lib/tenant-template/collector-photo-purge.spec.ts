import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { TenantTemplateStack } from './tenant-template-stack';

describe('TenantTemplateStack.grantCollectorPhotoPurge (#2431)', () => {
  it('lets the role delete and list versions in collector folders only', () => {
    const stack = new Stack(new App(), 'PurgeHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const role = new iam.Role(stack, 'Worker', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    TenantTemplateStack.grantCollectorPhotoPurge(role, '123456789012', 'ap-south-1');
    const policies = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Policy')) as any[];
    const bucket = 'arn:aws:s3:::edforge-documents-123456789012-ap-south-1';
    expect(policies.flatMap((p) => p.Properties.PolicyDocument.Statement)).toEqual([
      { Effect: 'Allow', Action: ['s3:DeleteObject', 's3:DeleteObjectVersion'], Resource: `${bucket}/tenants/*/documents/*/collector/*` },
      { Effect: 'Allow', Action: 's3:ListBucketVersions', Resource: bucket, Condition: { StringLike: { 's3:prefix': 'tenants/*/documents/*/collector/*' } } },
    ]);
  });
});
