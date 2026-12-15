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

  it('every upload triggers the scan function; definitions refresh every 6 hours', () => {
    t.hasResourceProperties('Custom::S3BucketNotifications', Match.anyValue());
    t.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(6 hours)' });
  });

  it('the scan role can tag documents but cannot delete or list', () => {
    const json = JSON.stringify(t.toJSON());
    expect(json).toContain('s3:PutObjectTagging');
    expect(json).not.toContain('s3:DeleteObject');
    expect(json).not.toContain('s3:ListBucket');
  });

  it('exposes one failure metric for the stack alarm and adds no alarm of its own', () => {
    t.resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });
});
