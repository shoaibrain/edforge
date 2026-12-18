import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile, readFile, stat, readdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { GetObjectCommand, GetObjectTaggingCommand, HeadObjectCommand, PutObjectCommand, PutObjectTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import { processClean } from './process';
import { scannerWritten } from './process-core';
import {
  DEFINITIONS_PREFIX, DEFINITION_BASES, DEFINITION_EXTENSIONS, MAX_SCAN_BYTES, isPatchedDatabase, pickDefinition, type DefinitionCandidate, decodeS3Key, isScannable, tagSetFor, verdictFromExit, type ScanVerdict,
} from './scan-core';

const s3 = new S3Client({});
const DB_DIR = '/tmp/clamdb';
let loadedEtags: Record<string, string> = {};
/** Forgets the warm container's copies (tests). */
export const forgetLoadedDefinitions = (): void => { loadedEtags = {}; };

interface S3Event { Records?: Array<{ s3: { bucket: { name: string }; object: { key: string; size?: number } } }> }

function run(cmd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out }));
  });
}

async function download(bucket: string, key: string, to: string, versionId?: string): Promise<string | undefined> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }));
  await pipeline(res.Body as Readable, createWriteStream(to));
  return res.ETag;
}

/**
 * S3 answers a HEAD of a missing key with 404 only to a caller that may list the bucket; this role
 * cannot, so a missing key comes back 403 (and a database stored under neither name still stops the
 * scan with "no definitions stored"). Any other failure is real and is rethrown.
 */
function absentFromHead(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  const name = (error as { name?: string }).name;
  return status === 404 || status === 403 || name === 'NotFound' || name === 'AccessDenied';
}

/** The newest stored copy of a database (`.cvd` or `.cld`); undefined when none is stored. */
async function newestStored(bucket: string, base: string): Promise<DefinitionCandidate | undefined> {
  const found: DefinitionCandidate[] = [];
  for (const extension of DEFINITION_EXTENSIONS) {
    try {
      const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: `${DEFINITIONS_PREFIX}${base}.${extension}` }));
      found.push({ extension, lastModified: head.LastModified?.getTime() ?? 0, etag: head.ETag ?? '' });
    } catch (error) {
      if (!absentFromHead(error)) throw error;
    }
  }
  return pickDefinition(found);
}

/** Pull the three databases from S3, each under the extension it was stored with (never renamed), reusing a warm container's copy while the ETag still matches. */
export async function ensureDefinitions(bucket: string): Promise<void> {
  console.log(JSON.stringify({ msg: 'loading definitions' }));
  await mkdir(DB_DIR, { recursive: true });
  for (const base of DEFINITION_BASES) {
    const newest = await newestStored(bucket, base);
    if (!newest) throw new Error(`no ${base} definitions stored (tried ${DEFINITION_EXTENSIONS.map((e) => `${base}.${e}`).join(', ')})`);
    const name = `${base}.${newest.extension}`;
    if (loadedEtags[base] === `${name}:${newest.etag}`) continue;
    await download(bucket, DEFINITIONS_PREFIX + name, `${DB_DIR}/${name}`);
    if (newest.extension === 'cvd' && isPatchedDatabase(await readFile(`${DB_DIR}/${name}`))) {
      throw new Error(`${name} is a patched copy stored under a .cvd name; run the definitions refresh`);
    }
    for (const other of DEFINITION_EXTENSIONS) if (other !== newest.extension) await rm(`${DB_DIR}/${base}.${other}`, { force: true });
    loadedEtags[base] = `${name}:${newest.etag}`;
  }
}

interface ScannedObject {
  verdict: ScanVerdict | 'own_write';
  bytes?: Buffer;
  contentType?: string;
  etag?: string;
  versionId?: string;
}

/** Scans the version the HEAD saw; a clean result keeps its bytes for the post-scan steps. */
export async function scanOne(bucket: string, key: string): Promise<ScannedObject> {
  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  const facts = { contentType: head.ContentType, etag: head.ETag, versionId: head.VersionId };
  const tags = await s3.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key, VersionId: head.VersionId }));
  if (scannerWritten(tags.TagSet)) return { verdict: 'own_write', ...facts };
  if ((head.ContentLength ?? 0) > MAX_SCAN_BYTES) return { verdict: 'rejected', ...facts };
  await ensureDefinitions(bucket);
  const work = `/tmp/scan-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await mkdir(work, { recursive: true });
  try {
    const file = `${work}/object`;
    await download(bucket, key, file, head.VersionId);
    const { code, out } = await run('clamscan', ['--database', DB_DIR, '--no-summary', '--max-filesize=30M', '--max-scansize=60M', file]);
    const verdict = verdictFromExit(code);
    if (verdict === 'error') console.error(JSON.stringify({ msg: 'clamscan failed', code, out: out.slice(0, 500) }));
    return { verdict, ...facts, ...(verdict === 'clean' && { bytes: await readFile(file) }) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * S3 ObjectCreated: scan, then (clean only) check the bytes and clean up
 * images (process.ts) before the clean tag. Tags name the scanned version, so
 * a newer upload that raced this one is never marked by it. Errors throw so
 * Lambda retries and then dead-letters.
 */
export async function handler(event: S3Event): Promise<void> {
  for (const rec of event.Records ?? []) {
    const bucket = rec.s3.bucket.name;
    const key = decodeS3Key(rec.s3.object.key);
    if (!isScannable(key)) continue;
    const scanned = await scanOne(bucket, key);
    if (scanned.verdict === 'error') throw new Error(`scan failed for an object in ${bucket}`);
    if (scanned.verdict === 'own_write') continue;
    let verdict: string = scanned.verdict;
    let detail: Record<string, unknown> = {};
    if (scanned.verdict === 'clean' && scanned.bytes) {
      const outcome = await processClean(s3, { bucket, key, bytes: scanned.bytes, contentType: scanned.contentType, etag: scanned.etag, versionId: scanned.versionId });
      verdict = outcome.verdict;
      detail = outcome.verdict === 'clean' ? { rewritten: outcome.rewritten, thumbnail: outcome.thumbnail } : outcome.verdict === 'rejected' ? { reason: outcome.reason } : {};
      if (outcome.verdict === 'rejected') await tag(bucket, key, scanned.versionId, 'rejected');
    } else {
      await tag(bucket, key, scanned.versionId, scanned.verdict);
    }
    console.log(JSON.stringify({ msg: 'scanned', verdict, ...detail, key: key.replace(/^tenants\/[^/]+\//, 'tenants/*/') }));
  }
}

async function tag(bucket: string, key: string, versionId: string | undefined, verdict: ScanVerdict): Promise<void> {
  await s3.send(new PutObjectTaggingCommand({ Bucket: bucket, Key: key, VersionId: versionId, Tagging: { TagSet: tagSetFor(key, verdict) } }));
}

/** Scheduled: freshclam into /tmp, then store any changed definition file back to S3. */
export async function updateDefinitions(): Promise<void> {
  const bucket = process.env.DOCUMENTS_BUCKET;
  if (!bucket) throw new Error('DOCUMENTS_BUCKET is not set');
  await rm(DB_DIR, { recursive: true, force: true });
  await mkdir(DB_DIR, { recursive: true });
  loadedEtags = {};
  // Nothing stored, or a patched copy under a .cvd name: freshclam fetches a whole signed one.
  for (const base of DEFINITION_BASES) {
    const newest = await newestStored(bucket, base).catch(() => undefined);
    if (!newest) continue;
    const to = `${DB_DIR}/${base}.${newest.extension}`;
    await download(bucket, `${DEFINITIONS_PREFIX}${base}.${newest.extension}`, to);
    if (newest.extension === 'cvd' && isPatchedDatabase(await readFile(to))) await rm(to, { force: true });
  }
  const conf = `DatabaseDirectory ${DB_DIR}\nDatabaseMirror database.clamav.net\nMaxAttempts 3\nScriptedUpdates yes\n`;
  await writeFile('/tmp/freshclam.conf', conf);
  const { code, out } = await run('freshclam', ['--config-file=/tmp/freshclam.conf', '--stdout']);
  if (code !== 0) throw new Error(`freshclam exited ${code}: ${out.slice(-300)}`);
  const present = new Set(await readdir(DB_DIR));
  for (const base of DEFINITION_BASES) {
    // Each database is stored under its real name; a patched .cld replaces a stale .cvd's role because the newest copy is the one scanned.
    const files = DEFINITION_EXTENSIONS.map((e) => `${base}.${e}`).filter((n) => present.has(n));
    if (files.length === 0) throw new Error(`definition ${base} missing after freshclam`);
    for (const name of files) {
      const info = await stat(`${DB_DIR}/${name}`);
      if (info.size < 1024) throw new Error(`definition ${name} is empty`);
    }
    const name = (await Promise.all(files.map(async (n) => ({ n, m: (await stat(`${DB_DIR}/${n}`)).mtimeMs })))).sort((a, b) => b.m - a.m)[0].n;
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: DEFINITIONS_PREFIX + name, Body: await readFile(`${DB_DIR}/${name}`) }));
  }
  console.log(JSON.stringify({ msg: 'definitions updated' }));
}
