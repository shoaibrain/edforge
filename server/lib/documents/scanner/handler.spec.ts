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
