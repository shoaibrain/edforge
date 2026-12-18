import { GetObjectCommand, GetObjectTaggingCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Document storage (#1843, story D2): the one place that builds document
 * keys, signs URLs and reads a document's scan state. The bucket, the
 * tenant-prefix role policy and the ClamAV scanner are D1 (#1842): an object
 * is readable only once the scanner tagged it scan=clean, so every status
 * decision here fails closed.
 */

export const UPLOAD_URL_SECONDS = 300;
/** A signed read is short because every issue is audited and a leaked link should die fast. */
export const DOWNLOAD_URL_SECONDS = 120;
export const SCAN_TAG = 'scan';
/** The 96px copy the scanner writes beside an image original (#1844 D3, #2200 decision 6). */
export const THUMBNAIL_NAME = 'w96.jpg';
export const THUMBNAIL_MAX_BYTES = 256 * 1024;

/** `.../v<n>/original` -> `.../v<n>/derived/w96.jpg`; any other key has no copy. */
export function thumbnailKey(originalKey: string): string | undefined {
  return /\/original$/.test(originalKey) ? originalKey.replace(/\/original$/, `/derived/${THUMBNAIL_NAME}`) : undefined;
}
export type DocumentScanState = 'clean' | 'infected' | 'rejected' | 'pending';
export type StoredDocumentStatus = 'pending' | 'scanning' | 'ready' | 'quarantined';

export interface DocumentKeyParts {
  tenantId: string;
  schoolId: string;
  ownerType: string;
  ownerId: string;
  documentId: string;
  version: number;
}

/** Opaque keys: ids only, never a file name or a person's name. */
export function documentKey(p: DocumentKeyParts): string {
  return ['tenants', p.tenantId, 'documents', p.schoolId, p.ownerType, p.ownerId, p.documentId, `v${p.version}`, 'original'].join('/');
}

/** The file's real type from its first bytes; the browser-declared type is never trusted. */
export function sniffContentType(head: Uint8Array): 'application/pdf' | 'image/jpeg' | 'image/png' | undefined {
  const b = head;
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return 'application/pdf';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  return undefined;
}

/** Only an explicit clean tag is ready; no tag yet means the scan has not finished. */
export function statusFromScan(scan: DocumentScanState): StoredDocumentStatus {
  if (scan === 'clean') return 'ready';
  if (scan === 'infected' || scan === 'rejected') return 'quarantined';
  return 'scanning';
}

export interface DocumentObjectState {
  contentType?: string;
  contentLength?: number;
  scan: DocumentScanState;
}

type ClientFactory = (jwtToken: string) => Promise<S3Client>;

export class DocumentObjectStorage {
  constructor(private readonly clientFactory: ClientFactory) {}

  static bucket(): string {
    const b = process.env.DOCUMENTS_BUCKET;
    if (!b) throw new Error('DOCUMENTS_BUCKET is not set');
    return b;
  }

  async uploadUrl(jwtToken: string, key: string, contentType: string, contentLength: number): Promise<string> {
    const client = await this.clientFactory(jwtToken);
    return getSignedUrl(client, new PutObjectCommand({ Bucket: DocumentObjectStorage.bucket(), Key: key, ContentType: contentType, ContentLength: contentLength }), { expiresIn: UPLOAD_URL_SECONDS });
  }

  /** Stores a file the service made itself (an issued certificate); the scanner tags it like any upload. */
  async put(jwtToken: string, key: string, body: Uint8Array, contentType: string): Promise<void> {
    const client = await this.clientFactory(jwtToken);
    await client.send(new PutObjectCommand({ Bucket: DocumentObjectStorage.bucket(), Key: key, Body: body, ContentType: contentType, ContentLength: body.length }));
  }

  async downloadUrl(jwtToken: string, key: string, fileName: string, inline = false): Promise<string> {
    const client = await this.clientFactory(jwtToken);
    const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fileName)}`;
    return getSignedUrl(client, new GetObjectCommand({ Bucket: DocumentObjectStorage.bucket(), Key: key, ResponseContentDisposition: disposition }), { expiresIn: DOWNLOAD_URL_SECONDS });
  }

  /**
   * The object's scan state, plus its type and size once it is clean; null when
   * nothing was uploaded. The role may read tags of any object but may read the
   * object itself (HEAD included) only once it is tagged clean, so an unscanned
   * object answers on its tags alone. The role has no s3:ListBucket, so S3
   * answers a missing key with 403, not 404; callers pass only keys they built
   * under the caller's own tenant.
   */
  async inspect(jwtToken: string, key: string): Promise<DocumentObjectState | null> {
    const client = await this.clientFactory(jwtToken);
    const bucket = DocumentObjectStorage.bucket();
    let tags;
    try {
      tags = await client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    const value = tags.TagSet?.find((t) => t.Key === SCAN_TAG)?.Value;
    const scan: DocumentScanState = value === 'clean' || value === 'infected' || value === 'rejected' ? value : 'pending';
    if (scan !== 'clean') return { scan };
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return { contentType: head.ContentType, contentLength: uploadedLength(head.ContentLength, tags.TagSet), scan };
  }

  /**
   * A small clean object's bytes, or null when it is missing or not readable
   * (no clean tag: the role policy refuses it; S3 answers 403 for a missing
   * key without list rights). Larger than `maxBytes` is refused, never streamed.
   */
  async readSmall(jwtToken: string, key: string, maxBytes: number): Promise<Buffer | null> {
    const client = await this.clientFactory(jwtToken);
    let out;
    try {
      out = await client.send(new GetObjectCommand({ Bucket: DocumentObjectStorage.bucket(), Key: key }));
    } catch (error) {
      if (isMissing(error) || (error as { name?: string }).name === 'NoSuchKey' || (error as { name?: string }).name === 'AccessDenied') return null;
      throw error;
    }
    if ((out.ContentLength ?? 0) > maxBytes) {
      (out.Body as { destroy?: () => void } | undefined)?.destroy?.();
      return null;
    }
    return out.Body ? Buffer.from(await out.Body.transformToByteArray()) : null;
  }

  /** A clean object's bytes, or null when it is larger than `maxBytes` (S3 refuses an unscanned one). */
  async read(jwtToken: string, key: string, maxBytes: number): Promise<Uint8Array | null> {
    const client = await this.clientFactory(jwtToken);
    const out = await client.send(new GetObjectCommand({ Bucket: DocumentObjectStorage.bucket(), Key: key }));
    if (!out.Body || (out.ContentLength ?? 0) > maxBytes) {
      (out.Body as { destroy?: () => void } | undefined)?.destroy?.();
      return null;
    }
    return out.Body.transformToByteArray();
  }

  /** The first bytes of a clean object (S3 refuses an unscanned one), for the type check. */
  async firstBytes(jwtToken: string, key: string, count = 16): Promise<Uint8Array> {
    const client = await this.clientFactory(jwtToken);
    const out = await client.send(new GetObjectCommand({ Bucket: DocumentObjectStorage.bucket(), Key: key, Range: `bytes=0-${count - 1}` }));
    return out.Body ? out.Body.transformToByteArray() : new Uint8Array();
  }
}

/**
 * #1844 D3: the scanner rewrites an image without its location metadata and
 * tags the new version with the uploaded length, so the size the upload
 * announced still matches. Only the scanner can write tags; object metadata is
 * never trusted here because an uploader can set it.
 */
export function uploadedLength(stored: number | undefined, tags: ReadonlyArray<{ Key?: string; Value?: string }> | undefined): number | undefined {
  const source = Number(tags?.find((t) => t.Key === 'edforge-source-length')?.Value);
  return Number.isSafeInteger(source) && source > 0 ? source : stored;
}

function isMissing(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  return e.name === 'NotFound' || e.name === 'Forbidden' || status === 404 || status === 403;
}
