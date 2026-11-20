import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { TenantTemplateStack } from './tenant-template-stack';

/** CORE-5.B01: the job-context HMAC key is a generated secret passed as a dynamic reference. */
describe('TenantTemplateStack.jobContextKeyReplacements (CORE-5.B01)', () => {
  function build() {
    const stack = new Stack(new App(), 'JobContextKeyHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    return { stack, replacements: TenantTemplateStack.jobContextKeyReplacements(stack) };
  }

  it('creates one generated 64-character secret without punctuation', () => {
    const t = Template.fromStack(build().stack);
    t.resourceCountIs('AWS::SecretsManager::Secret', 1);
    t.hasResourceProperties('AWS::SecretsManager::Secret', { GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false } });
  });

  it('JOB_CONTEXT_KEY resolves to a secretsmanager dynamic reference, never a value in the template', () => {
    const { stack, replacements } = build();
    const resolved = JSON.stringify(stack.resolve(replacements['<JOB_CONTEXT_KEY>']));
    expect(resolved).toContain('{{resolve:secretsmanager:');
    expect(resolved).toContain(':SecretString:');
  });
});
