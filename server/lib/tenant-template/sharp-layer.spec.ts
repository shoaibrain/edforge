import { TenantTemplateStack } from './tenant-template-stack';

describe('sharp layer on the service functions (#1777)', () => {
  it('finance and identity get it; academics does not', () => {
    expect(TenantTemplateStack.usesSharp('finance')).toBe(true);
    expect(TenantTemplateStack.usesSharp('identity')).toBe(true);
    expect(TenantTemplateStack.usesSharp('academics')).toBe(false);
  });
});
