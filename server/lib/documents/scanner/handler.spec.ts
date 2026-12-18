import { S3Client } from '@aws-sdk/client-s3';
import { handler } from './handler';

const KEY = 'tenants/t1/documents/s1/student/st1/d1/v1/original';

describe('scanner handler: versions it wrote itself', () => {
  afterEach(() => jest.restoreAllMocks());

  it('skips a version carrying its own length tag: no download, no scan, no tag change', async () => {
    const sent: string[] = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) => {
      sent.push(cmd.constructor.name);
      if (cmd.constructor.name === 'HeadObjectCommand') return { ContentLength: 700, ContentType: 'image/jpeg', ETag: '"e"', VersionId: 'v2' };
      if (cmd.constructor.name === 'GetObjectTaggingCommand') return { TagSet: [{ Key: 'scan', Value: 'clean' }, { Key: 'edforge-source-length', Value: '1000' }] };
      throw new Error(`unexpected ${cmd.constructor.name}`);
    }) as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await handler({ Records: [{ s3: { bucket: { name: 'b' }, object: { key: KEY } } }] });
    expect(sent).toEqual(['HeadObjectCommand', 'GetObjectTaggingCommand']);
  });

  it('reads the tags of the exact version the HEAD saw', async () => {
    const inputs: Array<{ name: string; input: Record<string, unknown> }> = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      inputs.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === 'HeadObjectCommand') return { ContentLength: 700, VersionId: 'v9' };
      if (cmd.constructor.name === 'GetObjectTaggingCommand') return { TagSet: [{ Key: 'edforge-source-length', Value: '5' }] };
      throw new Error('unexpected');
    }) as never);
    await handler({ Records: [{ s3: { bucket: { name: 'b' }, object: { key: KEY } } }] });
    expect(inputs[1]).toEqual({ name: 'GetObjectTaggingCommand', input: { Bucket: 'b', Key: KEY, VersionId: 'v9' } });
  });
});

describe('scanner handler: definition databases keep their own extension', () => {
  afterEach(() => jest.restoreAllMocks());

  it('loads the newest of daily.cvd and daily.cld under its real name and drops the other', async () => {
    const { Readable } = await import('node:stream');
    const { readdir, rm, mkdir, writeFile } = await import('node:fs/promises');
    const { ensureDefinitions, forgetLoadedDefinitions } = await import('./handler');
    forgetLoadedDefinitions();
    await rm('/tmp/clamdb', { recursive: true, force: true });
    await mkdir('/tmp/clamdb', { recursive: true });
    await writeFile('/tmp/clamdb/daily.cvd', 'stale');
    const stored: Record<string, number> = { 'main.cvd': 5, 'bytecode.cvd': 5, 'daily.cvd': 1, 'daily.cld': 9 };
    const downloaded: string[] = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string }; input: { Key: string } }) => {
      const name = cmd.input.Key.replace('_system/clamav/', '');
      if (cmd.constructor.name === 'HeadObjectCommand') {
        if (!(name in stored)) throw Object.assign(new Error('nf'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { LastModified: new Date(stored[name]), ETag: `"${name}"` };
      }
      downloaded.push(name);
      return { Body: Readable.from([Buffer.from('db')]), ETag: `"${name}"` };
    }) as never);
    await ensureDefinitions('b');
    expect(downloaded.sort()).toEqual(['bytecode.cvd', 'daily.cld', 'main.cvd']);
    expect((await readdir('/tmp/clamdb')).sort()).toEqual(['bytecode.cvd', 'daily.cld', 'main.cvd']);
  });

  it('a database stored under neither name stops the scan', async () => {
    const { ensureDefinitions, forgetLoadedDefinitions } = await import('./handler');
    forgetLoadedDefinitions();
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async () => {
      throw Object.assign(new Error('nf'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    }) as never);
    await expect(ensureDefinitions('b')).rejects.toThrow('no main definitions stored');
  });

  it('a real S3 error is not mistaken for "not stored"', async () => {
    const { ensureDefinitions, forgetLoadedDefinitions } = await import('./handler');
    forgetLoadedDefinitions();
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async () => { throw Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }); }) as never);
    await expect(ensureDefinitions('b')).rejects.toThrow('denied');
  });
});
