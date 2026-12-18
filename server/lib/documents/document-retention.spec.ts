import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DocumentRetention } from './document-retention';

type Stmt = { Action: string | string[]; Resource: unknown; Condition?: Record<string, unknown> };

function synth(mode?: string) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  new DocumentRetention(stack, 'Ret', { bucketName: 'edforge-documents-111111111111-ap-south-1', mode });
  return Template.fromStack(stack);
}
const statements = (t: Template): Stmt[] =>
  Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement as Stmt[]);

describe('DocumentRetention (#1850)', () => {
  it('runs daily and is report-only unless mode is delete', () => {
    const t = synth();
    t.hasResourceProperties('AWS::Lambda::Function', { FunctionName: 'edforge-documents-retention', Environment: { Variables: { DOCUMENT_RETENTION_MODE: 'report' } } });
    t.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'cron(15 21 * * ? *)' });
    synth('delete').hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: { DOCUMENT_RETENTION_MODE: 'delete' } } });
    synth('yes').hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: { DOCUMENT_RETENTION_MODE: 'report' } } });
  });

  it('deletes only document objects, lists only under tenants/, and stays in tenant partitions of the academics table', () => {
    const s = statements(synth());
    const byAction = (a: string) => s.filter((x) => ([] as string[]).concat(x.Action).includes(a));
    expect(byAction('s3:DeleteObject').map((x) => x.Resource)).toEqual(['arn:aws:s3:::edforge-documents-111111111111-ap-south-1/tenants/*/documents/*']);
    expect(byAction('s3:ListBucket')[0].Condition).toEqual({ StringLike: { 's3:prefix': ['tenants/', 'tenants/*'] } });
    const ddb = byAction('dynamodb:DeleteItem');
    expect(ddb).toHaveLength(1);
    expect(ddb[0].Action).toEqual(['dynamodb:Query', 'dynamodb:DeleteItem']);
    expect(ddb[0].Resource).toBe('arn:aws:dynamodb:ap-south-1:111111111111:table/edforge-academics-basic');
    expect(ddb[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['????????-????-????-????-????????????'] } });
    const all = JSON.stringify(s);
    for (const a of ['s3:GetObject', 's3:PutObject', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:GetItem']) expect(all).not.toContain(a);
  });

  it('may Scan only the identity table, to find tenants with no objects yet', () => {
    const scans = statements(synth()).filter((x) => ([] as string[]).concat(x.Action).includes('dynamodb:Scan'));
    expect(scans).toHaveLength(1);
    expect(scans[0].Action).toBe('dynamodb:Scan');
    expect(scans[0].Resource).toBe('arn:aws:dynamodb:ap-south-1:111111111111:table/edforge-identity-basic');
  });
});
