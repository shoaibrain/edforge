import { BrandingController } from './branding.controller';
import { BrandingService } from './branding.service';

const branding = {
  formalName: 'Alder Ridge School',
  colorPalette: { primary: '#123456' },
  logoS3Key: 'tenants/t/schools/s/branding/logo/l.png',
  principalSignatureS3Key: 'tenants/t/schools/s/branding/signature/a.png',
  sealS3Key: 'tenants/t/schools/s/branding/seal/b.png',
  letterheadBackgroundS3Key: 'tenants/t/schools/s/branding/letterhead/c.png',
  signatories: [{ id: 'hod', name: 'R. Moss', title: 'Head', signatureS3Key: 'tenants/t/schools/s/branding/signature/d.png' }],
};

function controller(mayConfigure: boolean) {
  const ddb = { getClient: async () => ({}), getItem: async () => ({ branding }) };
  const presigner = { presignGet: async (_jwt: string, key: string) => `signed:${key}` };
  const service = new BrandingService(ddb as never, presigner as never, {} as never, {} as never);
  const roles = { checkPermission: jest.fn().mockResolvedValue({ allowed: mayConfigure }) };
  return { controller: new BrandingController(service, roles as never), roles };
}

const req = { headers: { authorization: 'Bearer jwt' } } as never;
const tenant = (globalRole = 'TenantUser') => ({ userId: 'u', tenantId: 't', email: '', globalRole, username: 'u' }) as never;

const hidden = ['principalSignature', 'seal', 'letterheadBackground', 'signatories'];

describe('GET /schools/:schoolId/branding — signature, seal and letterhead images', () => {
  const previous = process.env.INTERNAL_API_KEY;
  beforeAll(() => { process.env.INTERNAL_API_KEY = 'test-internal-key'; });
  afterAll(() => {
    if (previous === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = previous;
  });

  it.each([[undefined], ['wrong-key']])('leaves them and their keys out for other signed-in users (key %s)', async (key) => {
    const out = await controller(false).controller.getBranding('s', tenant(), req, key);
    expect(Object.keys(out.urls ?? {})).toEqual(['logo']);
    expect(JSON.stringify(out)).not.toMatch(/signature\/|seal\/|letterhead\//);
    expect(out.branding).toMatchObject({ formalName: 'Alder Ridge School', colorPalette: { primary: '#123456' } });
    expect(out.branding?.signatories).toEqual([{ id: 'hod', name: 'R. Moss', title: 'Head' }]);
  });

  it('asks for the right at the school in the path', async () => {
    const { controller: c, roles } = controller(false);
    await c.getBranding('s', tenant(), req);
    expect(roles.checkPermission).toHaveBeenCalledWith(
      { resource: 'branding', action: 'configure', schoolId: 's' },
      expect.objectContaining({ userId: 'u', tenantId: 't' }),
    );
  });

  it.each([
    ['whoever may configure this school', true, 'TenantUser', undefined],
    ['the tenant admin', false, 'TenantAdmin', undefined],
    ['our own services printing for a family', false, 'TenantUser', 'test-internal-key'],
  ])('gives them to %s', async (_who, mayConfigure, role, key) => {
    const out = await controller(mayConfigure).controller.getBranding('s', tenant(role), req, key);
    for (const asset of hidden) expect(out.urls).toHaveProperty(asset);
    expect(out.branding?.sealS3Key).toBe(branding.sealS3Key);
  });
});
