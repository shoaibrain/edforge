const sharp = require('sharp') as typeof import('sharp').default;
import { preparePhoto, sniffPhotoType, thumbnailKeyOf } from './photo-images';

describe('profile photo images (#1777)', () => {
  it('sniffs JPEG, PNG and WebP from the bytes and nothing else', async () => {
    const webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).webp().toBuffer();
    expect(sniffPhotoType(webp)).toBe('image/webp');
    expect(sniffPhotoType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffPhotoType(Buffer.from('GIF89a'))).toBeUndefined();
    expect(sniffPhotoType(Buffer.from('<svg/>'))).toBeUndefined();
  });

  it('the 96px copy sits beside the photo and can never be taken for a photo key', () => {
    expect(thumbnailKeyOf('tenants/t/users/u/photo/abc.png')).toBe('tenants/t/users/u/photo/abc.w96.jpg');
    expect(thumbnailKeyOf('tenants/t/staff/s/photo/abc.webp')).toBe('tenants/t/staff/s/photo/abc.w96.jpg');
  });

  it('without sharp the photo is stored as before: no rewrite, no copy', async () => {
    expect(await preparePhoto(Buffer.from([1]), 'image/png', null)).toEqual({});
  });

  it('a WebP with EXIF is rewritten as WebP', async () => {
    const webp = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#123' } }).withExif({ IFD0: { Make: 'PhoneCo' } }).webp().toBuffer();
    const out = await preparePhoto(webp, 'image/webp', sharp);
    const meta = await sharp(out.rewritten!).metadata();
    expect([meta.format, meta.exif]).toEqual(['webp', undefined]);
  });
});
