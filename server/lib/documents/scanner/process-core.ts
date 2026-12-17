/**
 * Post-scan processing (#1844, story D3). Pure decisions only; process.ts
 * runs them with sharp and S3. A clean file is opened only after ClamAV
 * passed it, and it becomes readable (tag scan=clean) only after these steps.
 */

export type SniffedType = 'application/pdf' | 'image/jpeg' | 'image/png';

/** The 96px copy the lists and avatars use (#2200 decision 6). */
export const THUMB_PX = 96;
export const THUMB_NAME = `w${THUMB_PX}.jpg`;
/** A decompression bomb stops here; a 10 MB upload of a real photo is far below it. */
export const MAX_INPUT_PIXELS = 50_000_000;
/** Object metadata the processor writes on a rewritten original. */
/**
 * Tag on a version the scanner rewrote: the uploaded length. Only the scanner
 * can write tags (uploads and service roles cannot), so unlike object metadata
 * an uploader cannot set it.
 */
export const SOURCE_LENGTH_TAG = 'edforge-source-length';
/** The old version of a rewritten original still carries location data; this tag value keeps it unreadable until it expires. */
export const SUPERSEDED_TAG_VALUE = 'superseded';

/** Same rule as common-utils sniffContentType; the scanner image bundles no service code. */
export function sniffType(b: Uint8Array): SniffedType | undefined {
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return 'application/pdf';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  return undefined;
}

/**
 * The bytes decide the type. A file whose bytes are none of the three allowed
 * kinds, or that names another kind than its bytes, is refused. A writer that
 * named no type (or the S3 default) gets the sniffed one; the service still
 * compares it with what the upload announced.
 */
export function typeDecision(declared: string | undefined, head: Uint8Array): { ok: true; type: SniffedType } | { ok: false; reason: 'unknown_bytes' | 'type_mismatch' } {
  const sniffed = sniffType(head);
  if (!sniffed) return { ok: false, reason: 'unknown_bytes' };
  const named = (declared ?? '').split(';')[0].trim().toLowerCase();
  if (named && named !== 'binary/octet-stream' && named !== 'application/octet-stream' && named !== sniffed) return { ok: false, reason: 'type_mismatch' };
  return { ok: true, type: sniffed };
}

export function isImage(type: SniffedType): type is 'image/jpeg' | 'image/png' {
  return type === 'image/jpeg' || type === 'image/png';
}

export interface ImageMetadataFacts {
  exif?: unknown;
  xmp?: unknown;
  iptc?: unknown;
  orientation?: number;
}

/** Rewrite only when the file carries metadata that can hold a location (EXIF, XMP, IPTC) or needs turning upright. */
export function needsRewrite(meta: ImageMetadataFacts): boolean {
  return Boolean(meta.exif || meta.xmp || meta.iptc || (meta.orientation !== undefined && meta.orientation !== 1));
}

/** An object the processor already rewrote is not rewritten again when its own write fires the next event. */
/** True on a version the scanner itself wrote, read from its tags. */
export function scannerWritten(tags: ReadonlyArray<{ Key?: string; Value?: string }> | undefined): boolean {
  const value = Number(tags?.find((t) => t.Key === SOURCE_LENGTH_TAG)?.Value);
  return Number.isSafeInteger(value) && value > 0;
}

/** `.../<doc>/v<n>/original` -> `.../<doc>/v<n>/derived/<name>`; other keys get no derived copy. */
export function derivedKey(originalKey: string, name: string): string | undefined {
  if (!/\/original$/.test(originalKey)) return undefined;
  return originalKey.replace(/\/original$/, `/derived/${name}`);
}
