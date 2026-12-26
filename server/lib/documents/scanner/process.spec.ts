const sharp = require('sharp') as typeof import('sharp').default;
import { processClean } from './process';
import { derivedKey, scannerWritten, needsRewrite, sniffType, typeDecision } from './process-core';

const KEY = 'tenants/t1/documents/s1/student/st1/d1/v1/original';
const pdf = Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF', 'latin1');

/** A JPEG with EXIF (a GPS block and orientation 6), as a phone camera writes it. */
async function phoneJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 200, g: 80, b: 40 } } })
    .withMetadata({ orientation: 6 })
    .withExif({ IFD0: { Make: 'PhoneCo', Model: 'X1' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '27/1 42/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '85/1 19/1 0/1' } })
    .jpeg()
    .toBuffer();
}

async function plainPng(): Promise<Buffer> {
  return sharp({ create: { width: 200, height: 300, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.5 } } }).png().toBuffer();
}

type Sent = { name: string; input: Record<string, unknown> };
function recorder(fail?: (name: string) => unknown): { s3: { send: jest.Mock }; sent: Sent[] } {
  const sent: Sent[] = [];
  const s3 = {
    send: jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      const f = fail?.(cmd.constructor.name);
      if (f) throw f;
      return {};
    }),
  };
  return { s3, sent };
}

describe('post-scan decisions (#1844 D3)', () => {
  it('the bytes decide the type; a different named type is refused', () => {
    expect(sniffType(pdf)).toBe('application/pdf');
    expect(typeDecision('application/pdf', pdf)).toEqual({ ok: true, type: 'application/pdf' });
    expect(typeDecision('image/jpeg', pdf)).toEqual({ ok: false, reason: 'type_mismatch' });
    expect(typeDecision('application/pdf', Buffer.from('MZ\x90\x00', 'latin1'))).toEqual({ ok: false, reason: 'unknown_bytes' });
    expect(typeDecision('text/html', Buffer.from('<html>'))).toEqual({ ok: false, reason: 'unknown_bytes' });
  });

  it('a writer that named no type, or the S3 default, gets the sniffed type', () => {
    expect(typeDecision(undefined, pdf)).toEqual({ ok: true, type: 'application/pdf' });
    expect(typeDecision('binary/octet-stream', pdf)).toEqual({ ok: true, type: 'application/pdf' });
    expect(typeDecision('Application/PDF; charset=binary', pdf)).toEqual({ ok: true, type: 'application/pdf' });
  });

  it('rewrites only images with metadata that can hold a location or need turning upright', () => {
    expect(needsRewrite({})).toBe(false);
    expect(needsRewrite({ orientation: 1 })).toBe(false);
    expect(needsRewrite({ orientation: 6 })).toBe(true);
    expect(needsRewrite({ exif: Buffer.from('x') })).toBe(true);
    expect(needsRewrite({ xmp: Buffer.from('x') })).toBe(true);
    expect(needsRewrite({ iptc: Buffer.from('x') })).toBe(true);
    expect(scannerWritten([{ Key: 'scan', Value: 'clean' }, { Key: 'edforge-source-length', Value: '1200' }])).toBe(true);
    expect(scannerWritten([{ Key: 'scan', Value: 'clean' }])).toBe(false);
    expect(scannerWritten([{ Key: 'edforge-source-length', Value: 'x' }])).toBe(false);
    expect(scannerWritten(undefined)).toBe(false);
  });

  it('derived copies sit beside a versioned original only', () => {
    expect(derivedKey(KEY, 'w96.jpg')).toBe('tenants/t1/documents/s1/student/st1/d1/v1/derived/w96.jpg');
    expect(derivedKey('tenants/t1/documents/s1/issued/st1/x.pdf', 'w96.jpg')).toBeUndefined();
  });
});

describe('processClean (#1844 D3)', () => {
  it('a PDF is tagged clean on the scanned version and nothing else is written', async () => {
    const { s3, sent } = recorder();
    const out = await processClean(s3, { bucket: 'b', key: KEY, bytes: pdf, contentType: 'application/pdf', etag: '"e1"', versionId: 'v1' });
    expect(out).toEqual({ verdict: 'clean', rewritten: false, thumbnail: false });
    expect(sent).toEqual([{ name: 'PutObjectTaggingCommand', input: { Bucket: 'b', Key: KEY, VersionId: 'v1', Tagging: { TagSet: [{ Key: 'scan', Value: 'clean' }] } } }]);
  });

  it('bytes that are not what the upload named are rejected and never tagged clean', async () => {
    const { s3, sent } = recorder();
    expect(await processClean(s3, { bucket: 'b', key: KEY, bytes: pdf, contentType: 'image/png', versionId: 'v1' })).toEqual({ verdict: 'rejected', reason: 'type_mismatch' });
    expect(await processClean(s3, { bucket: 'b', key: KEY, bytes: Buffer.from('MZ\x90\x00 not a doc', 'latin1'), contentType: 'application/pdf' })).toEqual({ verdict: 'rejected', reason: 'unknown_bytes' });
    expect(sent).toEqual([]);
  });

  it('a phone photo loses its EXIF and GPS, is turned upright, is written back If-Match already clean, and the old version is closed', async () => {
    const original = await phoneJpeg();
    expect((await sharp(original).metadata()).exif).toBeDefined();
    expect((await sharp(original).metadata()).orientation).toBe(6);
    expect(original.includes(Buffer.from('PhoneCo'))).toBe(true);
    const { s3, sent } = recorder();
    const out = await processClean(s3, { bucket: 'b', key: KEY, bytes: original, contentType: 'image/jpeg', etag: '"e1"', versionId: 'v1' });
    expect(out).toEqual({ verdict: 'clean', rewritten: true, thumbnail: true });
    expect(sent.map((s) => s.name)).toEqual(['PutObjectCommand', 'PutObjectTaggingCommand', 'PutObjectCommand']);

    const put = sent[0].input;
    expect(put).toMatchObject({ Bucket: 'b', Key: KEY, ContentType: 'image/jpeg', IfMatch: '"e1"', Tagging: `scan=clean&edforge-source-length=${original.length}` });
    expect(put.Metadata).toBeUndefined();
    const meta = await sharp(put.Body as Buffer).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    expect([meta.width, meta.height]).toEqual([240, 320]);
    expect((put.Body as Buffer).includes(Buffer.from('PhoneCo'))).toBe(false);

    expect(sent[1].input).toEqual({ Bucket: 'b', Key: KEY, VersionId: 'v1', Tagging: { TagSet: [{ Key: 'scan', Value: 'superseded' }] } });

    const thumb = sent[2].input;
    expect(thumb).toMatchObject({ Bucket: 'b', Key: 'tenants/t1/documents/s1/student/st1/d1/v1/derived/w96.jpg', ContentType: 'image/jpeg', Tagging: 'scan=clean' });
    const t = await sharp(thumb.Body as Buffer).metadata();
    expect([t.format, t.width, t.height]).toEqual(['jpeg', 96, 96]);
  });

  it('an image with no metadata is not rewritten: copy first, then the clean tag on the scanned version', async () => {
    const { s3, sent } = recorder();
    const out = await processClean(s3, { bucket: 'b', key: KEY, bytes: await plainPng(), contentType: 'image/png', etag: '"e1"', versionId: 'v1' });
    expect(out).toEqual({ verdict: 'clean', rewritten: false, thumbnail: true });
    expect(sent.map((s) => s.name)).toEqual(['PutObjectCommand', 'PutObjectTaggingCommand']);
    expect(sent[0].input.Key).toBe('tenants/t1/documents/s1/student/st1/d1/v1/derived/w96.jpg');
    expect(sent[1].input).toMatchObject({ Key: KEY, VersionId: 'v1' });
  });

  it('upload metadata cannot skip the location strip: the image is judged on its bytes alone', async () => {
    const { s3, sent } = recorder();
    const out = await processClean(s3, { bucket: 'b', key: KEY, bytes: await phoneJpeg(), contentType: 'image/jpeg', etag: '"e2"', versionId: 'v2', metadata: { 'edforge-processed': '1', 'edforge-source-length': '1' } } as never);
    expect(out).toEqual({ verdict: 'clean', rewritten: true, thumbnail: true });
    expect(sent.map((s) => s.name)).toEqual(['PutObjectCommand', 'PutObjectTaggingCommand', 'PutObjectCommand']);
  });

  it('a newer upload in between wins: the If-Match write fails and nothing is tagged', async () => {
    const { s3, sent } = recorder((name) => (name === 'PutObjectCommand' ? Object.assign(new Error('pre'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }) : undefined));
    const out = await processClean(s3, { bucket: 'b', key: KEY, bytes: await phoneJpeg(), contentType: 'image/jpeg', etag: '"e1"', versionId: 'v1' });
    expect(out).toEqual({ verdict: 'superseded' });
    expect(sent.map((s) => s.name)).toEqual(['PutObjectCommand']);
  });

  it('an image that will not decode is rejected; a JPEG header on garbage is not an image', async () => {
    const { s3, sent } = recorder();
    const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
    expect(await processClean(s3, { bucket: 'b', key: KEY, bytes: fake, contentType: 'image/jpeg', versionId: 'v1' })).toEqual({ verdict: 'rejected', reason: 'undecodable_image' });
    expect(sent).toEqual([]);
  });

  it('an image over the pixel cap is rejected (decompression bomb)', async () => {
    const huge = await sharp({ create: { width: 8000, height: 7000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();
    const { s3, sent } = recorder();
    expect(await processClean(s3, { bucket: 'b', key: KEY, bytes: huge, contentType: 'image/png', versionId: 'v1' })).toEqual({ verdict: 'rejected', reason: 'undecodable_image' });
    expect(sent).toEqual([]);
  });

  it('an S3 failure throws so the event is retried and then dead-lettered', async () => {
    const { s3 } = recorder((name) => (name === 'PutObjectTaggingCommand' ? new Error('throttled') : undefined));
    await expect(processClean(s3, { bucket: 'b', key: KEY, bytes: pdf, contentType: 'application/pdf', versionId: 'v1' })).rejects.toThrow('throttled');
  });
});
