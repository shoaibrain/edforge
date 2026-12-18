import { DOWNLOAD_URL_SECONDS, DocumentObjectStorage, documentKey, sniffContentType, statusFromScan, uploadedLength } from './document-storage';

const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('document storage helpers (#1843)', () => {
  it('keys hold ids only, under the tenant documents prefix', () => {
    const key = documentKey({ tenantId: 't1', schoolId: 's1', ownerType: 'student', ownerId: 'st1', documentId: 'd1', version: 2 });
    expect(key).toBe('tenants/t1/documents/s1/student/st1/d1/v2/original');
  });

  it('the type comes from the bytes, not the declared header', () => {
    expect(sniffContentType(pdf)).toBe('application/pdf');
    expect(sniffContentType(jpg)).toBe('image/jpeg');
    expect(sniffContentType(png)).toBe('image/png');
    expect(sniffContentType(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]))).toBeUndefined();
    expect(sniffContentType(new Uint8Array([]))).toBeUndefined();
  });

  it('only a clean tag makes a document ready; no tag means still scanning; infected or rejected is quarantined', () => {
    expect(statusFromScan('clean')).toBe('ready');
    expect(statusFromScan('pending')).toBe('scanning');
    expect(statusFromScan('infected')).toBe('quarantined');
    expect(statusFromScan('rejected')).toBe('quarantined');
  });

  it('signed reads live two minutes', () => {
    expect(DOWNLOAD_URL_SECONDS).toBe(120);
  });
});

describe('DocumentObjectStorage.inspect', () => {
  const OLD = process.env.DOCUMENTS_BUCKET;
  beforeAll(() => { process.env.DOCUMENTS_BUCKET = 'docs-test'; });
  afterAll(() => { process.env.DOCUMENTS_BUCKET = OLD; });
  const clientWith = (send: (cmd: { constructor: { name: string } }) => unknown) => ({ send: jest.fn(async (c) => send(c)) });

  it('null when the key is missing (S3 answers 403 without list rights)', async () => {
    const s = new DocumentObjectStorage(async () => clientWith(() => { throw Object.assign(new Error('x'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } }); }) as never);
    expect(await s.inspect('j', 'k')).toBeNull();
  });

  it('reads type and size once the object is clean; any other state answers on the tag alone and never reads the object', async () => {
    const seen: string[] = [];
    const mk = (tags: Array<{ Key: string; Value: string }>) => new DocumentObjectStorage(async () => clientWith((c) => {
      seen.push(c.constructor.name);
      return c.constructor.name === 'HeadObjectCommand' ? { ContentType: 'application/pdf', ContentLength: 10 } : { TagSet: tags };
    }) as never);
    expect(await mk([{ Key: 'scan', Value: 'clean' }]).inspect('j', 'k')).toEqual({ contentType: 'application/pdf', contentLength: 10, scan: 'clean' });
    seen.length = 0;
    expect(await mk([]).inspect('j', 'k')).toEqual({ scan: 'pending' });
    expect(await mk([{ Key: 'scan', Value: 'weird' }]).inspect('j', 'k')).toEqual({ scan: 'pending' });
    expect(await mk([{ Key: 'scan', Value: 'infected' }]).inspect('j', 'k')).toEqual({ scan: 'infected' });
    expect(seen).not.toContain('HeadObjectCommand');
  });

  it('a clean image the scanner rewrote reports its uploaded length, read from the scanner tag', async () => {
    const s = new DocumentObjectStorage(async () => clientWith((c) => (c.constructor.name === 'HeadObjectCommand'
      ? { ContentType: 'image/jpeg', ContentLength: 700 }
      : { TagSet: [{ Key: 'scan', Value: 'clean' }, { Key: 'edforge-source-length', Value: '1000' }] })) as never);
    expect(await s.inspect('j', 'k')).toEqual({ contentType: 'image/jpeg', contentLength: 1000, scan: 'clean' });
  });

  it('object metadata naming a length is never trusted', async () => {
    const s = new DocumentObjectStorage(async () => clientWith((c) => (c.constructor.name === 'HeadObjectCommand'
      ? { ContentType: 'image/jpeg', ContentLength: 700, Metadata: { 'edforge-processed': '1', 'edforge-source-length': '1000' } }
      : { TagSet: [{ Key: 'scan', Value: 'clean' }] })) as never);
    expect(await s.inspect('j', 'k')).toEqual({ contentType: 'image/jpeg', contentLength: 700, scan: 'clean' });
  });

  it('fails when the bucket is not configured', async () => {
    delete process.env.DOCUMENTS_BUCKET;
    await expect(new DocumentObjectStorage(async () => ({} as never)).uploadUrl('j', 'k', 'application/pdf', 1)).rejects.toThrow('DOCUMENTS_BUCKET');
    process.env.DOCUMENTS_BUCKET = 'docs-test';
  });
});

describe('DocumentObjectStorage.read (#1858 B6)', () => {
  const OLD = process.env.DOCUMENTS_BUCKET;
  beforeAll(() => { process.env.DOCUMENTS_BUCKET = 'docs-test'; });
  afterAll(() => { process.env.DOCUMENTS_BUCKET = OLD; });
  const body = (bytes: Uint8Array) => ({ transformToByteArray: jest.fn(async () => bytes), destroy: jest.fn() });

  it('returns the bytes within the limit, and null (dropping the stream) above it', async () => {
    const small = body(png);
    const s1 = new DocumentObjectStorage(async () => ({ send: jest.fn(async () => ({ Body: small, ContentLength: png.length })) }) as never);
    expect(await s1.read('j', 'k', 100)).toEqual(png);
    const big = body(png);
    const s2 = new DocumentObjectStorage(async () => ({ send: jest.fn(async () => ({ Body: big, ContentLength: 101 })) }) as never);
    expect(await s2.read('j', 'k', 100)).toBeNull();
    expect(big.transformToByteArray).not.toHaveBeenCalled();
    expect(big.destroy).toHaveBeenCalled();
  });
});

describe('uploadedLength (#1844 D3)', () => {
  it('a rewritten image reports the length the upload announced', () => {
    expect(uploadedLength(900, [{ Key: 'scan', Value: 'clean' }, { Key: 'edforge-source-length', Value: '1200' }])).toBe(1200);
  });

  it('without the tag, or with a bad value, the stored length stands', () => {
    expect(uploadedLength(900, [{ Key: 'scan', Value: 'clean' }])).toBe(900);
    expect(uploadedLength(900, [{ Key: 'edforge-source-length', Value: 'abc' }])).toBe(900);
    expect(uploadedLength(900, [{ Key: 'edforge-source-length', Value: '-4' }])).toBe(900);
    expect(uploadedLength(900, undefined)).toBe(900);
  });
});
