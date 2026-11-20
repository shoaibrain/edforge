import * as fs from 'fs';
import * as path from 'path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { TenantTemplateStack } from './tenant-template-stack';

/** CORE-13.B09: the cursor-sealing key is a generated secret, passed as a dynamic reference to the three services. */
describe('TenantTemplateStack.cursorKeyReplacements (CORE-13.B09)', () => {
  function build() {
    const stack = new Stack(new App(), 'CursorKeyHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    return { stack, replacements: TenantTemplateStack.cursorKeyReplacements(stack) };
  }

  it('creates one generated 64-character secret without punctuation', () => {
    const t = Template.fromStack(build().stack);
    t.resourceCountIs('AWS::SecretsManager::Secret', 1);
    t.hasResourceProperties('AWS::SecretsManager::Secret', { GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false } });
  });

  it('CURSOR_KEY resolves to a secretsmanager dynamic reference, never a value in the template', () => {
    const { stack, replacements } = build();
    const resolved = JSON.stringify(stack.resolve(replacements['<CURSOR_KEY>']));
    expect(resolved).toContain('{{resolve:secretsmanager:');
  });

  it('identity, academics and finance each receive CURSOR_KEY', () => {
    const info = JSON.parse(fs.readFileSync(path.join(__dirname, '../../service-info.txt'), 'utf8'));
    const envs: Record<string, Record<string, string>> = {};
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node && typeof node === 'object') {
        const o = node as Record<string, unknown>;
        if (typeof o.name === 'string' && o.environment && typeof o.environment === 'object') envs[o.name] = o.environment as Record<string, string>;
        Object.values(o).forEach(walk);
      }
    };
    walk(info);
    for (const svc of ['identity', 'academics', 'finance']) expect(envs[svc]?.CURSOR_KEY).toBe('<CURSOR_KEY>');
  });
});
