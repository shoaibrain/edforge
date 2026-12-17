import { Logger } from '@nestjs/common';
import type { Sharp, SharpOptions } from 'sharp';

/**
 * #1777 / #2200 decision 6 — what happens to a profile photo's bytes when its
 * upload completes: the bytes must be the type the upload named; a photo with
 * metadata that can hold a location (EXIF, XMP, IPTC) is rewritten without it,
 * turned upright; and a 96px copy is made for lists and avatars. Same rules as
 * the document scanner (server/lib/documents/scanner/process-core.ts).
 */

export type PhotoType = 'image/jpeg' | 'image/png' | 'image/webp';

export const THUMB_PX = 96;
/** A decompression bomb stops here; a real 2 MB photo is far below it. */
export const MAX_INPUT_PIXELS = 50_000_000;

const logger = new Logger('ProfilePhotoImages');

export function sniffPhotoType(b: Uint8Array): PhotoType | undefined {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return undefined;
}

/** `.../photo/<uuid>.png` -> `.../photo/<uuid>.w96.jpg` */
export function thumbnailKeyOf(photoKey: string): string {
  return photoKey.replace(/\.(jpg|png|webp)$/, '.w96.jpg');
}

type SharpFactory = (input?: Buffer, options?: SharpOptions) => Sharp;
let cached: SharpFactory | null | undefined;

/**
 * sharp is native and arrives as a Lambda layer; without it (a local run, or
 * the layer not attached yet) photos still save, unprocessed, as before.
 */
export function loadSharp(): SharpFactory | null {
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require('sharp') as SharpFactory;
  } catch (error) {
    logger.warn(`sharp is not available; photos are stored without the location strip or the 96px copy: ${(error as Error).message}`);
    cached = null;
  }
  return cached;
}

export class PhotoUnreadableError extends Error {}

export interface PreparedPhoto {
  /** Present when the original had to be rewritten. */
  rewritten?: Buffer;
  thumbnail?: Buffer;
}

export async function preparePhoto(bytes: Buffer, type: PhotoType, sharp: SharpFactory | null = loadSharp()): Promise<PreparedPhoto> {
  if (!sharp) return {};
  const open = (input: Buffer) => sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });
  try {
    const meta = await open(bytes).metadata();
    const needsRewrite = Boolean(meta.exif || meta.xmp || meta.iptc || (meta.orientation !== undefined && meta.orientation !== 1));
    let current = bytes;
    let rewritten: Buffer | undefined;
    if (needsRewrite) {
      const img = open(bytes).rotate().keepIccProfile();
      rewritten = await (type === 'image/jpeg' ? img.jpeg({ quality: 92, chromaSubsampling: '4:4:4' }) : type === 'image/png' ? img.png({ compressionLevel: 9 }) : img.webp({ quality: 90 })).toBuffer();
      current = rewritten;
    }
    const thumbnail = await open(current)
      .rotate()
      .resize(THUMB_PX, THUMB_PX, { fit: 'cover', position: 'attention' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 80 })
      .toBuffer();
    return { rewritten, thumbnail };
  } catch (error) {
    throw new PhotoUnreadableError((error as Error).message);
  }
}
