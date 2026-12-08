import {
  IMMUTABLE_IMAGE_CACHE,
  REVALIDATE_IMAGE_CACHE,
  cachedImageHeaders,
  sendCachedImage,
} from '../cached-image-response';

function fakeRes() {
  const res: any = { headers: {} as Record<string, string> };
  res.set = jest.fn((h: Record<string, string>) => { Object.assign(res.headers, h); return res; });
  res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
  res.type = jest.fn((t: string) => { res.contentType = t; return res; });
  res.send = jest.fn((b: Buffer) => { res.body = b; return res; });
  res.end = jest.fn(() => res);
  return res;
}

const image = { bytes: Buffer.from([1, 2, 3]), contentType: 'image/png', version: 'v2' };

describe('cached image response (R4B-6 / R4B-7)', () => {
  it('a request naming the current version is cacheable for a year, immutable', () => {
    expect(cachedImageHeaders('v2', 'v2')).toMatchObject({ 'Cache-Control': IMMUTABLE_IMAGE_CACHE, ETag: '"v2"' });
    expect(IMMUTABLE_IMAGE_CACHE).toBe('private, max-age=31536000, immutable');
  });

  it('a stale or missing version must revalidate', () => {
    expect(cachedImageHeaders('v2', 'v1')['Cache-Control']).toBe(REVALIDATE_IMAGE_CACHE);
    expect(cachedImageHeaders('v2')['Cache-Control']).toBe('private, no-cache');
  });

  it('sends the bytes with the content type and headers', () => {
    const res = fakeRes();
    sendCachedImage({ headers: {} }, res, image, 'v2');
    expect(res.statusCode).toBe(200);
    expect(res.contentType).toBe('image/png');
    expect(res.body).toBe(image.bytes);
    expect(res.headers).toMatchObject({ 'Cache-Control': IMMUTABLE_IMAGE_CACHE, ETag: '"v2"', 'X-Content-Type-Options': 'nosniff' });
  });

  it('answers 304 without a body when If-None-Match names the version', () => {
    const res = fakeRes();
    sendCachedImage({ headers: { 'if-none-match': 'W/"v1", "v2"' } }, res, image);
    expect(res.statusCode).toBe(304);
    expect(res.send).not.toHaveBeenCalled();
    expect(res.headers.ETag).toBe('"v2"');
  });

  it('sends the bytes when If-None-Match names another version', () => {
    const res = fakeRes();
    sendCachedImage({ headers: { 'if-none-match': '"v1"' } }, res, image);
    expect(res.statusCode).toBe(200);
  });
});
