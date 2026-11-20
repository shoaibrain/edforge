import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { TenantTemplateStack } from './tenant-template-stack';

/** CORE-5.B08: the academics worker may invoke the identity jobs function, and only that function. */
describe('TenantTemplateStack.grantIdentityJobsInvoke (CORE-5.B08)', () => {
  function build() {
    const stack = new Stack(new App(), 'IdentityJobsHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const role = new iam.Role(stack, 'WorkerRole', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    const fn = new lambda.Function(stack, 'Worker', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.workerHandler', role, code: lambda.Code.fromInline('exports.workerHandler = async () => ({})') });
    const name = TenantTemplateStack.grantIdentityJobsInvoke(stack, { role, fn }, 'BASIC');
    return { t: Template.fromStack(stack), name };
  }

  it('names the identity jobs function by its fixed name', () => {
    expect(build().name).toBe('edforge-identity-basic-jobs');
  });

  it('grants lambda:InvokeFunction on exactly that function to the worker role', () => {
    build().t.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^WorkerRole') }],
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'lambda:InvokeFunction',
            Effect: 'Allow',
            Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':lambda:ap-south-1:123456789012:function:edforge-identity-basic-jobs']] },
          }),
        ]),
      },
    });
  });

  it('tells the worker the function name', () => {
    build().t.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'index.workerHandler',
      Environment: { Variables: Match.objectLike({ IDENTITY_JOBS_FUNCTION_NAME: 'edforge-identity-basic-jobs' }) },
    });
  });
});
