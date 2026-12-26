import { BrandingController } from './branding.controller';
import { logoUrlOf, logoVersionOf } from './branding.types';

const V = '9b2f7a7e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
const tenant = { userId: 'u1', tenantId: 't1', email: '', globalRole: 'TenantUser', username: 'u1' } as never;

function fakeRes() {
  const res: any = { headers: {} as Record<string, string>, statusCode: 200, body: undefined };
  res.set = jest.fn((k: string | Record<string, string>, v?: string) => {
    if (typeof k === 'string') res.headers[k] = v!;
    else Object.assign(res.headers, k);
    return res;
  });
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.type = jest.fn((t: string) => { res.headers['Content-Type'] = t; return res; });
  res.send = jest.fn((b: unknown) => { res.body = b; return res; });
  res.end = jest.fn(() => res);
  return res;
}

function build(contentType = 'image/png') {
  const service = {
    getLogoVersion: jest.fn().mockResolvedValue({ key: `k/${V}.png`, version: V }),
    getLogo: jest.fn().mockResolvedValue({ bytes: Buffer.from('img'), contentType, version: V }),
  };
  return { controller: new BrandingController(service as any, {} as any), service };
}

describe('GET /schools/:schoolId/logo (R4B-7)', () => {
  const req = (headers: Record<string, string> = {}) => ({ headers: { authorization: 'Bearer jwt', ...headers } }) as never;

  it('caches for a year when ?v= names the current version', async () => {
    const { controller } = build();
    const res = fakeRes();
    await controller.getLogo('s1', V, tenant, req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('private, max-age=31536000, immutable');
    expect(res.headers.ETag).toBe(`"${V}"`);
    expect(res.headers['Content-Type']).toBe('image/png');
    expect(res.body).toEqual(Buffer.from('img'));
  });

  it('revalidates when ?v= is stale or absent', async () => {
    const { controller } = build();
    for (const v of ['old-version', undefined]) {
      const res = fakeRes();
      await controller.getLogo('s1', v, tenant, req(), res);
      expect(res.headers['Cache-Control']).toBe('private, no-cache');
    }
  });

  it('answers 304 to a matching If-None-Match without reading the bytes', async () => {
    const { controller, service } = build();
    const res = fakeRes();
    await controller.getLogo('s1', 'stale', tenant, req({ 'if-none-match': `"${V}"` }), res);
    expect(res.statusCode).toBe(304);
    expect(service.getLogo).not.toHaveBeenCalled();
  });

  it('sandboxes an SVG logo', async () => {
    const { controller } = build('image/svg+xml');
    const res = fakeRes();
    await controller.getLogo('s1', V, tenant, req(), res);
    expect(res.headers['Content-Security-Policy']).toContain('sandbox');
  });

  it('versions by the key uuid, else by a hash of the key, and builds the list URL', () => {
    expect(logoVersionOf(`tenants/t/schools/s/branding/logo/${V.toUpperCase()}.png`)).toBe(V);
    const hashed = logoVersionOf('tenants/t/schools/s/branding/logo/legacy.png');
    expect(hashed).toMatch(/^[0-9a-f]{32}$/);
    expect(logoVersionOf('tenants/t/schools/s/branding/logo/other.png')).not.toBe(hashed);
    expect(logoUrlOf('s1', V)).toBe(`/schools/s1/logo?v=${V}`);
  });
});
