import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { ControlPlaneStack } from './control-plane-stack';
import { StaticSiteDistro } from '../shared-infra/static-site-distro';

describe('the tenant provisioner saves the record itself', () => {
  it('knows the seeder and may invoke it', () => {
    const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const env = { account: '111111111111', region: 'us-east-1' };
    const infra = new cdk.Stack(app, 'infra', { env });
    const accessLogsBucket = new s3.Bucket(infra, 'logs');
    const distro = new StaticSiteDistro(infra, 'admin', { allowedMethods: ['GET'], accessLogsBucket, env });
    const stack = new ControlPlaneStack(app, 'controlplane-stack', {
      env,
      systemAdminEmail: 'operator@example.test',
      accessLogsBucket,
      distro,
      adminSiteUrl: 'https://admin.example.test',
      corsAllowedOrigins: 'https://app.example.test',
      tenantApiUrl: 'https://api.example.test',
    });
    const resources = Template.fromStack(stack).toJSON().Resources as Record<string, any>;
    const provisioner = Object.values(resources).find((r) => r.Type === 'AWS::Lambda::Function' && r.Properties.FunctionName === 'edforge-tenant-provisioner')!;
    const seeder = provisioner.Properties.Environment.Variables.TENANT_SEEDER_FUNCTION_NAME.Ref as string;
    expect(resources[seeder].Type).toBe('AWS::Lambda::Function');

    const role = provisioner.Properties.Role['Fn::GetAtt'][0] as string;
    const statements = Object.values(resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy' && r.Properties.Roles.some((x: { Ref?: string }) => x.Ref === role))
      .flatMap((r) => r.Properties.PolicyDocument.Statement);
    expect(statements.some((s: any) => s.Action === 'lambda:InvokeFunction' && JSON.stringify(s.Resource).includes(seeder))).toBe(true);
  }, 60000);
});
