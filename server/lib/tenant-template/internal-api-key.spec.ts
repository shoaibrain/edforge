import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as crypto from 'crypto';
import { TenantTemplateStack } from './tenant-template-stack';

/**
 * CORE-1.B11 (SEC-15 containment): the internal service key is a generated
 * Secrets Manager secret handed to the functions as a CloudFormation dynamic
 * reference. The one-release INTERNAL_API_KEY_PREVIOUS was dropped by
 * CORE-3.B12.
 */
describe('TenantTemplateStack.internalApiKeyReplacements (CORE-1.B11)', () => {
  function build() {
    const stack = new Stack(new App(), 'InternalKeyHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const replacements = TenantTemplateStack.internalApiKeyReplacements(stack);
    return { stack, replacements };
  }

  it('creates one generated secret with no punctuation (safe in an HTTP header)', () => {
    const { stack } = build();
    const t = Template.fromStack(stack);
    t.resourceCountIs('AWS::SecretsManager::Secret', 1);
    t.hasResourceProperties('AWS::SecretsManager::Secret', {
      GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false },
    });
  });

  it('INTERNAL_API_KEY resolves to a secretsmanager dynamic reference, not a value in the template', () => {
    const { stack, replacements } = build();
    const resolved = JSON.stringify(stack.resolve(replacements['<INTERNAL_API_KEY>']));
    expect(resolved).toContain('{{resolve:secretsmanager:');
    expect(resolved).toContain(':SecretString:');
    expect(resolved).not.toContain(crypto.createHash('sha256').update('edforge-internal-api-key:basic').digest('hex'));
  });

  it('no previous key is handed out any more (CORE-3.B12)', () => {
    const { replacements } = build();
    expect(Object.keys(replacements)).toEqual(['<INTERNAL_API_KEY>']);
  });
});
