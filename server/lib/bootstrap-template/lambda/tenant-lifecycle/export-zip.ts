/**
 * #1981 — a minimal streaming ZIP writer (PKZIP 2.0, no ZIP64) so the tenant
 * export needs no new dependency. Entries are whole buffers (one record file
 * or one document at a time); the archive leaves through `sink` in chunks of
 * at least `chunkBytes`, so an S3 multipart upload never holds the archive.
 * Names are UTF-8 (general-purpose flag bit 11). Limits: 65,535 entries and
 * 4 GiB, past which ZIP64 would be needed; the writer refuses rather than
 * produce an archive a school's computer cannot open.
 */
import { crc32, deflateRawSync } from 'zlib';

export const ZIP_MAX_ENTRIES = 0xffff;
export const ZIP_MAX_BYTES = 0xffffffff;

export type ZipSink = (chunk: Buffer) => Promise<void>;

interface CentralEntry {
  name: Buffer;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
  time: number;
  date: number;
}

/** DOS date and time fields for `at` (UTC). */
export function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.max(at.getUTCFullYear(), 1980);
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

export class ZipWriter {
  private readonly entries: CentralEntry[] = [];
  private readonly names = new Set<string>();
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private offset = 0;
  private finished = false;

  constructor(
    private readonly sink: ZipSink,
    private readonly opts: { chunkBytes?: number; now?: Date } = {},
  ) {}

  /** Bytes written so far (local headers and data); the archive size once finished. */
  get bytesWritten(): number {
    return this.offset;
  }

  get entryCount(): number {
    return this.entries.length;
  }

  /** Adds one file. `compress` deflates it (record files); documents are stored as they are (already compressed). */
  async add(name: string, data: Buffer, compress = true): Promise<void> {
    if (this.finished) throw new Error('zip already finished');
    if (!name || name.startsWith('/') || name.split('/').includes('..')) throw new Error(`unsafe zip entry name: ${name}`);
    if (this.names.has(name)) throw new Error(`duplicate zip entry: ${name}`);
    if (this.entries.length >= ZIP_MAX_ENTRIES) throw new Error(`export has more than ${ZIP_MAX_ENTRIES} files; ZIP64 is not supported`);
    const deflated = compress ? deflateRawSync(data) : undefined;
    const useDeflate = deflated !== undefined && deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data) >>> 0;
    const { time, date } = dosDateTime(this.opts.now ?? new Date());
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    const entryBytes = header.length + nameBuf.length + body.length;
    if (this.offset + entryBytes > ZIP_MAX_BYTES) throw new Error('export is larger than 4 GiB; ZIP64 is not supported');
    this.names.add(name);
    this.entries.push({ name: nameBuf, method, crc, compressedSize: body.length, size: data.length, offset: this.offset, time, date });
    this.offset += entryBytes;
    await this.push(header, nameBuf, body);
  }

  /** Writes the central directory and flushes everything left. */
  async finish(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    const parts: Buffer[] = [];
    let cdSize = 0;
    for (const e of this.entries) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(e.method, 10);
      h.writeUInt16LE(e.time, 12);
      h.writeUInt16LE(e.date, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.compressedSize, 20);
      h.writeUInt32LE(e.size, 24);
      h.writeUInt16LE(e.name.length, 28);
      h.writeUInt32LE(e.offset, 42);
      parts.push(h, e.name);
      cdSize += h.length + e.name.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(this.offset, 16);
    if (this.offset + cdSize + end.length > ZIP_MAX_BYTES) throw new Error('export is larger than 4 GiB; ZIP64 is not supported');
    this.offset += cdSize + end.length;
    await this.push(...parts, end);
    await this.flush();
  }

  private async push(...bufs: Buffer[]): Promise<void> {
    for (const b of bufs) {
      this.pending.push(b);
      this.pendingBytes += b.length;
    }
    if (this.pendingBytes >= (this.opts.chunkBytes ?? 8 * 1024 * 1024)) await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.pendingBytes === 0) return;
    const chunk = Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    await this.sink(chunk);
  }
}
