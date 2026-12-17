import { PutObjectCommand, PutObjectTaggingCommand, type S3Client } from '@aws-sdk/client-s3';
// sharp is CommonJS with a callable export and this tsconfig has no esModuleInterop.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import sharp = require('sharp');
import {
  MAX_INPUT_PIXELS, PROCESSED_META, SOURCE_LENGTH_META, SUPERSEDED_TAG_VALUE, THUMB_NAME, THUMB_PX,
  alreadyProcessed, derivedKey, isImage, needsRewrite, typeDecision, type SniffedType,
} from './process-core';
import { SCAN_TAG_KEY } from './scan-core';

sharp.cache(false);
sharp.concurrency(1);

export interface CleanObject {
  bucket: string;
  key: string;
  bytes: Buffer;
  contentType?: string;
  etag?: string;
  versionId?: string;
  metadata?: Record<string, string>;
}

export type ProcessOutcome =
  | { verdict: 'clean'; rewritten: boolean; thumbnail: boolean }
  | { verdict: 'rejected'; reason: 'unknown_bytes' | 'type_mismatch' | 'undecodable_image' }
  /** Someone uploaded again while this ran; that upload has its own event, so this one stops. */
  | { verdict: 'superseded' };

const CLEAN_TAGGING = `${SCAN_TAG_KEY}=clean`;

async function stripped(bytes: Buffer, type: 'image/jpeg' | 'image/png'): Promise<Buffer> {
  const img = sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).rotate().keepIccProfile();
  return type === 'image/jpeg' ? img.jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer() : img.png({ compressionLevel: 9 }).toBuffer();
}

export function thumbnail(bytes: Buffer): Promise<Buffer> {
  return sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
    .rotate()
    .resize(THUMB_PX, THUMB_PX, { fit: 'cover', position: sharp.strategy.attention })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 80 })
    .toBuffer();
}

function preconditionFailed(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'PreconditionFailed' || e.$metadata?.httpStatusCode === 412;
}

/**
 * After a clean ClamAV verdict: the bytes must be a PDF, JPEG or PNG and
 * match the type the upload named; an image loses any metadata that can hold
 * a location (turned upright first) and gets a 96px copy. Only then does the
 * original get the clean tag the role policy reads on. A rewritten original
 * is written in place (If-Match the scanned ETag) already tagged clean; its
 * old version, which still has the location, is tagged superseded so no
 * service role can open it before the 90-day noncurrent expiry.
 */
export async function processClean(s3: Pick<S3Client, 'send'>, obj: CleanObject): Promise<ProcessOutcome> {
  const decision = typeDecision(obj.contentType, obj.bytes.subarray(0, 16));
  if (!decision.ok) return { verdict: 'rejected', reason: decision.reason };
  const type: SniffedType = decision.type;

  if (!isImage(type)) {
    await s3.send(new PutObjectTaggingCommand({ Bucket: obj.bucket, Key: obj.key, VersionId: obj.versionId, Tagging: { TagSet: [{ Key: SCAN_TAG_KEY, Value: 'clean' }] } }));
    return { verdict: 'clean', rewritten: false, thumbnail: false };
  }

  let current = obj.bytes;
  let rewritten = false;
  try {
    if (!alreadyProcessed(obj.metadata) && needsRewrite(await sharp(obj.bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).metadata())) {
      current = await stripped(obj.bytes, type);
      rewritten = true;
    }
  } catch {
    return { verdict: 'rejected', reason: 'undecodable_image' };
  }

  let thumb: Buffer | undefined;
  const thumbKey = derivedKey(obj.key, THUMB_NAME);
  if (thumbKey) {
    try {
      thumb = await thumbnail(current);
    } catch {
      return { verdict: 'rejected', reason: 'undecodable_image' };
    }
  }

  if (rewritten) {
    try {
      await s3.send(new PutObjectCommand({
        Bucket: obj.bucket,
        Key: obj.key,
        Body: current,
        ContentType: type,
        IfMatch: obj.etag,
        Tagging: CLEAN_TAGGING,
        Metadata: { [PROCESSED_META]: '1', [SOURCE_LENGTH_META]: String(obj.bytes.length) },
      }));
    } catch (error) {
      if (preconditionFailed(error)) return { verdict: 'superseded' };
      throw error;
    }
    if (obj.versionId) {
      await s3.send(new PutObjectTaggingCommand({
        Bucket: obj.bucket, Key: obj.key, VersionId: obj.versionId, Tagging: { TagSet: [{ Key: SCAN_TAG_KEY, Value: SUPERSEDED_TAG_VALUE }] },
      }));
    }
  }

  if (thumb && thumbKey) {
    await s3.send(new PutObjectCommand({ Bucket: obj.bucket, Key: thumbKey, Body: thumb, ContentType: 'image/jpeg', Tagging: CLEAN_TAGGING }));
  }

  if (!rewritten) {
    await s3.send(new PutObjectTaggingCommand({ Bucket: obj.bucket, Key: obj.key, VersionId: obj.versionId, Tagging: { TagSet: [{ Key: SCAN_TAG_KEY, Value: 'clean' }] } }));
  }
  return { verdict: 'clean', rewritten, thumbnail: Boolean(thumb) };
}
