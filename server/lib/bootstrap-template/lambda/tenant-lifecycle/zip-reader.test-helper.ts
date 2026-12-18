/** Test-only (#1981): reads a ZIP back without tools outside Node. Not bundled: only specs import it. */
import { crc32, inflateRawSync } from 'zlib';

function assertEq(actual: unknown, expected: unknown): void {
  if (actual !== expected) throw new Error(`zip check failed: ${String(actual)} !== ${String(expected)}`);
}

/**
 * An independent reader: from the end-of-central-directory record through
 * every central entry to its local header, checking signatures, sizes and
 * CRC-32 the way unzip does. No tool outside Node is needed in CI.
 */
export function readZip(zip: Buffer): Record<string, string> {
  const eocd = zip.length - 22;
  assertEq(zip.readUInt32LE(eocd), 0x06054b50);
  const count = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  let p = zip.readUInt32LE(eocd + 16);
  assertEq(p + cdSize, eocd);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    assertEq(zip.readUInt32LE(p), 0x02014b50);
    assertEq(zip.readUInt16LE(p + 8) & 0x0800, 0x0800);
    const method = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const csize = zip.readUInt32LE(p + 20);
    const size = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28);
    const local = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    assertEq(zip.readUInt32LE(local), 0x04034b50);
    assertEq(zip.readUInt32LE(local + 14), crc);
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataStart, dataStart + csize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    assertEq(data.length, size);
    assertEq(crc32(data) >>> 0, crc);
    out[name] = data.toString('utf8');
    p += 46 + nameLen;
  }
  return out;
}
