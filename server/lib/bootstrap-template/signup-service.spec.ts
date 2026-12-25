import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as sbt from '@cdklabs/sbt-aws';
import { PlatformTable } from './platform-table';
import { SignupService } from './signup-service';

function synth() {
  const stack = new cdk.Stack(new cdk.App(), 'SignupTest', { env: { account: '111111111111', region: 'us-east-2' } });
  const eventManager = new sbt.EventManager(stack, 'EventManager');
  const platform = new PlatformTable(stack, 'Platform');
  new SignupService(stack, 'Signup', {
    eventManager, table: platform.table, allowedOrigin: 'https://signup.example.com', verifyUrlBase: 'https://signup.example.com/verify',
    sesFromAddress: 'no-reply@example.com', turnstileSecretArn: 'arn:aws:secretsmanager:us-east-2:111111111111:secret:turnstile-AbCdEf',
  });
  return Template.fromStack(stack);
}

describe('SignupService', () => {
  const t = synth();
  const statements = (fnName: string) => {
    const role = (Object.values(t.findResources('AWS::Lambda::Function')) as any[]).find((f) => f.Properties.FunctionName === fnName).Properties.Role['Fn::GetAtt'][0];
    return (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
      .filter((p) => p.Properties.Roles.some((r: any) => r.Ref === role))
      .flatMap((p) => p.Properties.PolicyDocument.Statement) as any[];
  };

  it('the public sign-up function can only create its own request rows, never touch caps, plans or school locks', () => {
    const rows = statements('edforge-signup-api').find((s) => s.Sid === 'CreateSignupRows');
    expect(rows.Action).toEqual(['dynamodb:PutItem', 'dynamodb:UpdateItem']);
    expect(rows.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['SIGNUP#*', 'LOCK#email#*', 'RATE#*']);
    expect(statements('edforge-signup-api').some((s) => [].concat(s.Action).includes('events:PutEvents'))).toBe(false);
  });

  it('the public function reads only sign-up, e-mail-lock and cap rows', () => {
    const read = statements('edforge-signup-api').find((s) => s.Sid === 'ReadForResendAndCapacity');
    expect(read.Action).toEqual('dynamodb:GetItem');
    expect(read.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['SIGNUP#*', 'LOCK#email#*', 'PLATFORM#CAPS']);
  });

  it('the verify function reaches only sign-up, lock and cap rows and may put exactly SignupApproved', () => {
    const rows = statements('edforge-signup-verify').find((s) => s.Sid === 'VerifySignupRows');
    expect(rows.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['SIGNUP#*', 'LOCK#*', 'PLATFORM#CAPS']);
    const put = statements('edforge-signup-verify').find((s) => s.Action === 'events:PutEvents');
    expect(put.Condition).toEqual({ StringEquals: { 'events:source': 'edforge.signup', 'events:detail-type': 'SignupApproved' } });
  });

  it('the worker may put only UUID-shaped plan keys and touch only sign-up and e-mail-lock rows otherwise', () => {
    const s = statements('edforge-signup-worker');
    expect(s.find((x) => x.Sid === 'WriteTrialPlanRow').Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['????????-????-????-????-????????????']);
    expect(s.find((x) => x.Sid === 'ApplySignupResults').Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['SIGNUP#*', 'LOCK#email#*', 'LOCK#emis#*', 'PLATFORM#CAPS']);
  });

  it('writes access logs for the public stage', () => {
    t.hasResourceProperties('AWS::ApiGatewayV2::Stage', { AccessLogSettings: Match.objectLike({ DestinationArn: Match.anyValue() }) });
  });

  it('the worker has no public route and a rule for each answer plus a 10-minute sweep', () => {
    const integrations = Object.values(t.findResources('AWS::ApiGatewayV2::Integration')).map((r: any) => JSON.stringify(r.Properties.IntegrationUri));
    expect(integrations).toHaveLength(2);
    expect(integrations.some((i) => /Worker/.test(i))).toBe(false);
    t.hasResourceProperties('AWS::Events::Rule', { EventPattern: Match.objectLike({ source: ['edforge.signup'], 'detail-type': ['SignupProvisionRefused'] }) });
    t.hasResourceProperties('AWS::Events::Rule', { EventPattern: Match.objectLike({ source: ['sbt.application.plane'], 'detail-type': Match.arrayWith(['sbt_aws_provisionSuccess', 'sbt_aws_provisionFailure']) }) });
    t.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(10 minutes)' });
  });

  it('routes only sign-up, resend and verify, one allowed origin, throttled', () => {
    const routes = Object.values(t.findResources('AWS::ApiGatewayV2::Route')).map((r: any) => r.Properties.RouteKey).sort();
    expect(routes).toEqual(['POST /signup', 'POST /signup/resend', 'POST /signup/verify']);
    t.hasResourceProperties('AWS::ApiGatewayV2::Api', { CorsConfiguration: Match.objectLike({ AllowOrigins: ['https://signup.example.com'] }) });
    t.hasResourceProperties('AWS::ApiGatewayV2::Stage', { DefaultRouteSettings: { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 } });
  });
});
