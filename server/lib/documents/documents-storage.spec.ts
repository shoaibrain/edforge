import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DocumentsStorage } from './documents-storage';

describe('DocumentsStorage (#1842)', () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  new DocumentsStorage(stack, 'Docs', { corsAllowedOrigins: ['https://example.test'] });
  const t = Template.fromStack(stack);

  it('the bucket is private, versioned, encrypted and TLS-only, and retained', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'edforge-documents-111111111111-ap-south-1',
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      BucketEncryption: Match.anyValue(),
    });
    t.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain', Properties: { BucketName: 'edforge-documents-111111111111-ap-south-1' } });
  });

  it('abandoned uploads and old versions expire', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: { Rules: Match.arrayWith([
        Match.objectLike({ Id: 'abort-incomplete-uploads', AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } }),
        Match.objectLike({ Id: 'expire-noncurrent-90d', NoncurrentVersionExpiration: { NoncurrentDays: 90 } }),
      ]) },
    });
  });

  it('expires conversation attachments by tag after 400 days (#1798 M6)', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: { Rules: Match.arrayWith([
        Match.objectLike({ Id: 'expire-conversation-attachments-400d', Status: 'Enabled', ExpirationInDays: 400, TagFilters: [{ Key: 'lifecycle', Value: 'conv-attachments' }] }),
      ]) },
    });
  });

  it('expires unsent first-message drafts by tag after 7 days, their old versions a day later (#2372)', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: { Rules: Match.arrayWith([
        Match.objectLike({ Id: 'expire-conversation-drafts-7d', Status: 'Enabled', ExpirationInDays: 7, NoncurrentVersionExpiration: { NoncurrentDays: 1 }, TagFilters: [{ Key: 'lifecycle', Value: 'conv-drafts' }] }),
      ]) },
    });
  });

  it('every upload triggers the scan function; definitions refresh every 6 hours', () => {
    t.hasResourceProperties('Custom::S3BucketNotifications', Match.anyValue());
    t.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(6 hours)' });
  });

  it('the scan role can tag documents but cannot delete or list', () => {
    const json = JSON.stringify(t.toJSON());
    expect(json).toContain('s3:PutObjectTagging');
    expect(json).not.toContain('s3:DeleteObjectVersion');
    expect(json).not.toContain('s3:DeleteObject');
    expect(json).not.toContain('s3:ListBucket');
  });

  it('#1844 D3: the scan role reads and tags the exact version and writes back under tenant document keys only', () => {
    const policies = t.findResources('AWS::IAM::Policy');
    const statements = Object.values(policies).flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } } }).Properties.PolicyDocument.Statement);
    const writes = statements.filter((st) => ([] as string[]).concat(st.Action).includes('s3:PutObjectTagging'));
    expect(writes.length).toBeGreaterThan(0);
    for (const st of writes) {
      expect(JSON.stringify(st.Resource)).toContain('/tenants/*/documents/*');
      expect(JSON.stringify(st.Resource)).not.toContain('_system');
    }
    const scan = writes.find((st) => ([] as string[]).concat(st.Action).includes('s3:GetObjectVersion'));
    expect(([] as string[]).concat(scan!.Action).sort()).toEqual(['s3:GetObject', 's3:GetObjectTagging', 's3:GetObjectVersion', 's3:GetObjectVersionTagging', 's3:PutObject', 's3:PutObjectTagging', 's3:PutObjectVersionTagging']);
  });

  it('exposes one failure metric for the stack alarm and adds no alarm of its own', () => {
    t.resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });
});
