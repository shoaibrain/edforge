import { S3Client } from '@aws-sdk/client-s3';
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

describe('AcademicFileStorageService.uploadUrl tagging', () => {
  beforeAll(() => { process.env.PDF_ASSETS_BUCKET = 'bucket'; });
  afterAll(() => { delete process.env.PDF_ASSETS_BUCKET; });
  const storage = new AcademicFileStorageService(async () => new S3Client({
    region: 'ap-south-1', credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', sessionToken: 'token' }, requestChecksumCalculation: 'WHEN_REQUIRED',
  }));

  it('signs the tag into the query string, so the browser sends no extra header', async () => {
    const url = new URL(await storage.uploadUrl('jwt', 'tenants/t/academics/messages/s/c/a', 'application/pdf', 10, 'lifecycle=conv-attachments'));
    expect(url.searchParams.get('x-amz-tagging')).toBe('lifecycle=conv-attachments');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).not.toContain('x-amz-tagging');
  });

  it('adds no tag when none is asked for', async () => {
    const url = new URL(await storage.uploadUrl('jwt', 'tenants/t/academics/classwork/i/a', 'application/pdf', 10));
    expect(url.searchParams.has('x-amz-tagging')).toBe(false);
  });
});
