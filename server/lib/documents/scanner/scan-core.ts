/**
 * Document malware scan (#1842, story D1). The functions here have no AWS or
 * process side effects of their own; the handler wires them to S3 and to the
 * ClamAV binaries so the decisions can be unit tested.
 */

export const SCAN_TAG_KEY = 'scan';
export type ScanVerdict = 'clean' | 'infected' | 'rejected' | 'error';

/** Largest object the scanner will open; the API caps uploads at 10 MB. */
export const MAX_SCAN_BYTES = 25 * 1024 * 1024;

/** Only objects a service wrote under a tenant's documents prefix are scanned; derived files are tagged by their writer. */
export function isScannable(key: string): boolean {
  return /^tenants\/[^/]+\/documents\//.test(key) && !key.includes('/derived/');
}

/** #1798 M6: files on conversation messages live under documents/messages/ and carry a lifecycle tag, which the bucket's rule expires with the conversation. */
export const LIFECYCLE_TAG_KEY = 'lifecycle';
export const MESSAGE_ATTACHMENT_LIFECYCLE = 'conv-attachments';
export function isMessageAttachment(key: string): boolean {
  return /^tenants\/[^/]+\/documents\/messages\//.test(key);
}

/**
 * #2372: a file announced before its conversation exists sits under documents/messages/<school>/drafts/. Sending it
 * copies it under the conversation, so the bytes left here are tagged to go after 7 days, sent or not.
 */
export const MESSAGE_DRAFT_LIFECYCLE = 'conv-drafts';
export function isMessageDraft(key: string): boolean {
  return /^tenants\/[^/]+\/documents\/messages\/[^/]+\/drafts\//.test(key);
}

/** The tags an object gets for a scan result: the result itself, plus the lifecycle tag for a message attachment or draft. */
export function tagSetFor(key: string, scan: string): Array<{ Key: string; Value: string }> {
  const lifecycle = isMessageDraft(key) ? MESSAGE_DRAFT_LIFECYCLE : isMessageAttachment(key) ? MESSAGE_ATTACHMENT_LIFECYCLE : undefined;
  return [{ Key: SCAN_TAG_KEY, Value: scan }, ...(lifecycle ? [{ Key: LIFECYCLE_TAG_KEY, Value: lifecycle }] : [])];
}

/** The same tags as an x-amz-tagging string, with any extra pairs (for a PutObject). */
export function taggingStringFor(key: string, scan: string, extra: Record<string, string> = {}): string {
  return [...tagSetFor(key, scan).map((t) => [t.Key, t.Value]), ...Object.entries(extra)].map(([k, v]) => `${k}=${v}`).join('&');
}

/** S3 event keys arrive URL-encoded with spaces as plus signs. */
export function decodeS3Key(raw: string): string {
  return decodeURIComponent(raw.replace(/\+/g, ' '));
}

/** clamscan exits 0 when clean, 1 when it found a signature, anything else is a failed scan. */
export function verdictFromExit(code: number | null): ScanVerdict {
  if (code === 0) return 'clean';
  if (code === 1) return 'infected';
  return 'error';
}

/** A document is readable only with this tag; an error leaves it unreadable and retried. */
export function tagFor(verdict: ScanVerdict): { Key: string; Value: string } {
  return { Key: SCAN_TAG_KEY, Value: verdict };
}

export const DEFINITION_BASES = ['main', 'daily', 'bytecode'] as const;
/** freshclam keeps a database as `<base>.cvd` (signed, whole) or `<base>.cld` (patched in place); ClamAV verifies a `.cvd` as signed, so a patched copy must keep its `.cld` name. */
export const DEFINITION_EXTENSIONS = ['cvd', 'cld'] as const;

export interface DefinitionCandidate { extension: (typeof DEFINITION_EXTENSIONS)[number]; lastModified: number; etag: string }

/** The newest stored copy of a database, by modification time; undefined when neither exists. */
export function pickDefinition(candidates: DefinitionCandidate[]): DefinitionCandidate | undefined {
  return [...candidates].sort((a, b) => b.lastModified - a.lastModified)[0];
}
export const DEFINITIONS_PREFIX = '_system/clamav/';

/**
 * A patched database (`.cld`) carries `X` where a signed `.cvd` has its md5 and signature, in the
 * header `ClamAV-VDB:time:version:sigs:flevel:md5:dsig:builder:stime`. One stored under a `.cvd`
 * name is the mistake that made every scan fail ("Can't verify database integrity"); the refresh
 * drops it so freshclam downloads a whole signed copy.
 */
export function isPatchedDatabase(head: Buffer): boolean {
  const fields = head.subarray(0, 512).toString('latin1').split(':');
  return fields[0] === 'ClamAV-VDB' && (fields[5] === 'X' || fields[6] === 'X');
}
