import { TenantObjectStorageService } from './tenant-object-storage.service';

describe('TenantObjectStorageService.get', () => {
  const bucket = process.env.PDF_ASSETS_BUCKET;
  beforeAll(() => {
    process.env.PDF_ASSETS_BUCKET = 'bucket';
  });
  afterAll(() => {
    if (bucket === undefined) delete process.env.PDF_ASSETS_BUCKET;
    else process.env.PDF_ASSETS_BUCKET = bucket;
  });

  const failingWith = (name: string, httpStatusCode: number) => {
    const service = new TenantObjectStorageService();
    const send = jest.fn().mockRejectedValue(Object.assign(new Error(name), { name, $metadata: { httpStatusCode } }));
    jest.spyOn(service, 'client').mockResolvedValue({ send } as never);
    return service;
  };

  it.each([
    ['NoSuchKey', 404],
    ['AccessDenied', 403],
  ])('returns null for %s (%i)', async (name, status) => {
    await expect(failingWith(name, status).get('jwt', 'key')).resolves.toBeNull();
  });

  it('throws any other failure', async () => {
    await expect(failingWith('InternalError', 500).get('jwt', 'key')).rejects.toThrow('InternalError');
  });
});
