/** #1981 — the streaming ZIP writer produces archives standard tools open. */
import { ZipWriter, dosDateTime } from './export-zip';
import { readZip } from './zip-reader.test-helper';

async function build(files: Array<[string, Buffer, boolean?]>, chunkBytes?: number): Promise<{ zip: Buffer; chunks: Buffer[] }> {
  const chunks: Buffer[] = [];
  const w = new ZipWriter(async (c) => { chunks.push(c); }, { chunkBytes, now: new Date('2026-12-16T10:20:30Z') });
  for (const [name, data, compress] of files) await w.add(name, data, compress ?? true);
  await w.finish();
  const zip = Buffer.concat(chunks);
  expect(zip.length).toBe(w.bytesWritten);
  return { zip, chunks };
}

describe('ZipWriter', () => {
  it('writes deflated and stored entries with UTF-8 names that read back intact', async () => {
    const big = Buffer.from('student,guardian\n'.repeat(5000));
    const { zip } = await build([
      ['identity/STUDENT.csv', big],
      ['documents/नेपाली.txt', Buffer.from('नमस्ते'), false],
      ['empty.txt', Buffer.alloc(0)],
    ]);
    expect(zip.length).toBeLessThan(big.length);
    const files = readZip(zip);
    expect(files['identity/STUDENT.csv']).toBe(big.toString());
    expect(files['documents/नेपाली.txt']).toBe('नमस्ते');
    expect(files['empty.txt']).toBe('');
  });

  it('streams in chunks of at least chunkBytes, only the last one smaller', async () => {
    const files: Array<[string, Buffer, boolean]> = Array.from({ length: 12 }, (_, i) => [`d/${i}.bin`, Buffer.alloc(1000, i), false]);
    const { chunks, zip } = await build(files, 2500);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks.slice(0, -1)) expect(c.length).toBeGreaterThanOrEqual(2500);
    expect(Object.keys(readZip(zip))).toHaveLength(12);
  });

  it('refuses unsafe and duplicate names', async () => {
    const w = new ZipWriter(async () => undefined);
    await expect(w.add('../etc/passwd', Buffer.from('x'))).rejects.toThrow(/unsafe/);
    await expect(w.add('/abs', Buffer.from('x'))).rejects.toThrow(/unsafe/);
    await w.add('a.txt', Buffer.from('x'));
    await expect(w.add('a.txt', Buffer.from('y'))).rejects.toThrow(/duplicate/);
  });

  it('encodes DOS date and time', () => {
    const { time, date } = dosDateTime(new Date('2026-12-16T10:20:30Z'));
    expect(date >> 9).toBe(46);
    expect((date >> 5) & 0xf).toBe(12);
    expect(date & 0x1f).toBe(16);
    expect(time >> 11).toBe(10);
    expect((time >> 5) & 0x3f).toBe(20);
    expect(time & 0x1f).toBe(15);
  });
});
