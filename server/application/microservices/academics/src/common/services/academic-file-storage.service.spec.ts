import { AcademicFileStorageService } from './academic-file-storage.service';

const s3Error = (name: string, httpStatusCode: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });

describe('AcademicFileStorageService.head (ACAD-8.B08/B09)', () => {
  const key = AcademicFileStorageService.key('tenant-1', 'classwork', 'item', 'file');
  const withSend = (send: jest.Mock) => new AcademicFileStorageService(async () => ({ send }) as never);

  beforeAll(() => { process.env.PDF_ASSETS_BUCKET = 'bucket'; });
  afterAll(() => { delete process.env.PDF_ASSETS_BUCKET; });

  it('returns the stored type and size', async () => {
    const storage = withSend(jest.fn().mockResolvedValue({ ContentType: 'application/pdf', ContentLength: 12 }));
    await expect(storage.head('jwt', key)).resolves.toEqual({ contentType: 'application/pdf', contentLength: 12 });
  });

  it.each([
    ['NotFound', 404],
    ['Forbidden', 403],
    ['AccessDenied', 403],
  ])('a missing key answered %s (%i) without s3:ListBucket reads as not uploaded', async (name, status) => {
    const storage = withSend(jest.fn().mockRejectedValue(s3Error(name, status)));
    await expect(storage.head('jwt', key)).resolves.toBeNull();
  });

  it('any other S3 failure is rethrown', async () => {
    const storage = withSend(jest.fn().mockRejectedValue(s3Error('InternalError', 500)));
    await expect(storage.head('jwt', key)).rejects.toThrow('InternalError');
  });
});
