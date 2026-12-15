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

export const DEFINITION_FILES = ['main.cvd', 'daily.cvd', 'bytecode.cvd'] as const;
export const DEFINITIONS_PREFIX = '_system/clamav/';
