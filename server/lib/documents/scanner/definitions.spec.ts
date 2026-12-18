import { EventEmitter } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';

const spawned: string[] = [];
let onFreshclam: () => Promise<void> = async () => undefined;
jest.mock('node:child_process', () => ({
  spawn: (cmd: string) => {
    spawned.push(cmd);
    const p: any = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    setImmediate(() => onFreshclam().then(() => p.emit('close', 0)));
    return p;
  },
}));

import { ensureDefinitions, forgetLoadedDefinitions, updateDefinitions } from './handler';

const patchedHead = `ClamAV-VDB:16 Dec 2026 11-41 +0000:28000:2000000:90:X:X:sigmgr:1765000000`;
const signedHead = `ClamAV-VDB:16 Dec 2026 11-41 +0000:28000:2000000:90:0123456789abcdef0123456789abcdef:MEUCIQ:sigmgr:1765000000`;
const body = (head: string) => Buffer.from(head.padEnd(2048, 'x'));

const NOT_FOUND = Object.assign(new Error('nf'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });

describe('definitions refresh', () => {
  beforeEach(async () => {
    process.env.DOCUMENTS_BUCKET = 'b';
    spawned.length = 0;
    forgetLoadedDefinitions();
    await rm('/tmp/clamdb', { recursive: true, force: true });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  function s3(stored: Record<string, Buffer>, modified: Record<string, number> = {}) {
    const puts: Record<string, Buffer> = {};
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      const name = String(cmd.input.Key).replace('_system/clamav/', '');
      if (cmd.constructor.name === 'PutObjectCommand') { puts[name] = cmd.input.Body as Buffer; return {}; }
      if (!(name in stored)) throw NOT_FOUND;
      if (cmd.constructor.name === 'GetObjectCommand') return { Body: Readable.from([stored[name]]), ETag: `"${name}"` };
      return { LastModified: new Date(modified[name] ?? 1), ETag: `"${name}"` };
    }) as never);
    return puts;
  }

  it('a freshclam-patched daily.cld is stored as daily.cld, never as daily.cvd', async () => {
    const puts = s3({ 'main.cvd': body(signedHead), 'daily.cvd': body(signedHead), 'bytecode.cvd': body(signedHead) });
    onFreshclam = async () => { await writeFile('/tmp/clamdb/daily.cld', body(patchedHead)); await rm('/tmp/clamdb/daily.cvd', { force: true }); };
    await updateDefinitions();
    expect(spawned).toEqual(['freshclam']);
    expect(Object.keys(puts).sort()).toEqual(['bytecode.cvd', 'daily.cld', 'main.cvd']);
    expect(puts['daily.cld'].toString().startsWith(patchedHead)).toBe(true);
    expect(puts['daily.cvd']).toBeUndefined();
  });

  it('a patched copy stored as daily.cvd is dropped before freshclam runs, so freshclam fetches a whole one', async () => {
    let sawDailyBeforeFreshclam: boolean | undefined;
    onFreshclam = async () => {
      sawDailyBeforeFreshclam = await readFile('/tmp/clamdb/daily.cvd').then(() => true, () => false);
      await writeFile('/tmp/clamdb/daily.cvd', body(signedHead));
    };
    const puts = s3({ 'main.cvd': body(signedHead), 'daily.cvd': body(patchedHead), 'bytecode.cvd': body(signedHead) });
    await updateDefinitions();
    expect(sawDailyBeforeFreshclam).toBe(false);
    expect(puts['daily.cvd'].toString().startsWith(signedHead)).toBe(true);
    expect(puts['daily.cld']).toBeUndefined();
  });

  it('nothing stored yet: freshclam fetches all three and each is stored under its own name', async () => {
    const puts = s3({});
    onFreshclam = async () => {
      await mkdir('/tmp/clamdb', { recursive: true });
      for (const f of ['main.cvd', 'daily.cld', 'bytecode.cvd']) await writeFile(`/tmp/clamdb/${f}`, body(f.endsWith('cld') ? patchedHead : signedHead));
    };
    await updateDefinitions();
    expect(Object.keys(puts).sort()).toEqual(['bytecode.cvd', 'daily.cld', 'main.cvd']);
  });

  it('the scanner refuses a patched copy under a .cvd name with a clear message', async () => {
    s3({ 'main.cvd': body(signedHead), 'daily.cvd': body(patchedHead), 'bytecode.cvd': body(signedHead) });
    await expect(ensureDefinitions('b')).rejects.toThrow('patched copy stored under a .cvd name');
  });
});

