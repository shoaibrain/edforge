import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as crypto from 'crypto';
import { TenantTemplateStack } from './tenant-template-stack';

/**
 * CORE-1.B11 (SEC-15 containment): the internal service key is a generated
 * Secrets Manager secret handed to the functions as a CloudFormation dynamic
 * reference, and the old tenant-name-derived key survives one release as
 * INTERNAL_API_KEY_PREVIOUS.
 */
describe('TenantTemplateStack.internalApiKeyReplacements (CORE-1.B11)', () => {
  function build() {
    const stack = new Stack(new App(), 'InternalKeyHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const replacements = TenantTemplateStack.internalApiKeyReplacements(stack, 'basic');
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

  it('INTERNAL_API_KEY_PREVIOUS is the old derived key, so callers on either key authenticate during the rollout', () => {
    const { replacements } = build();
    expect(replacements['<INTERNAL_API_KEY_PREVIOUS>']).toBe(
      crypto.createHash('sha256').update('edforge-internal-api-key:basic').digest('hex'),
    );
  });
});
