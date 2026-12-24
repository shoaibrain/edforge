import { taggingStringFor, tagSetFor, decodeS3Key, isScannable, tagFor, verdictFromExit, MAX_SCAN_BYTES, isPatchedDatabase } from './scan-core';

describe('document scan decisions (#1842)', () => {
  it('scans originals under a tenant documents prefix only', () => {
    expect(isScannable('tenants/t1/documents/s1/student/st1/d1/1/original')).toBe(true);
    expect(isScannable('tenants/t1/documents/s1/student/st1/d1/1/derived/thumb.webp')).toBe(false);
    expect(isScannable('tenants/t1/academics/students/x')).toBe(false);
    expect(isScannable('_system/clamav/daily.cvd')).toBe(false);
  });

  it('maps clamscan exit codes: 0 clean, 1 infected, anything else is an error that leaves the file unreadable', () => {
    expect(verdictFromExit(0)).toBe('clean');
    expect(verdictFromExit(1)).toBe('infected');
    expect(verdictFromExit(2)).toBe('error');
    expect(verdictFromExit(null)).toBe('error');
  });

  it('only a clean verdict yields the tag value the role policy allows', () => {
    expect(tagFor('clean')).toEqual({ Key: 'scan', Value: 'clean' });
    for (const v of ['infected', 'rejected', 'error'] as const) expect(tagFor(v).Value).not.toBe('clean');
  });

  it('decodes S3 event keys (plus signs and percent escapes)', () => {
    expect(decodeS3Key('tenants/t1/documents/a+b%2Bc')).toBe('tenants/t1/documents/a b+c');
  });

  it('refuses objects over the scan size cap', () => {
    expect(MAX_SCAN_BYTES).toBeGreaterThan(10 * 1024 * 1024);
  });
});

describe('isPatchedDatabase', () => {
  const head = (md5: string, dsig: string) => Buffer.from(`ClamAV-VDB:16 Dec 2026 11-41 +0000:28000:2000000:90:${md5}:${dsig}:sigmgr:1765000000`.padEnd(512, '\0'));
  it('tells a patched .cld header from a signed .cvd one', () => {
    expect(isPatchedDatabase(head('X', 'X'))).toBe(true);
    expect(isPatchedDatabase(head('0123456789abcdef0123456789abcdef', 'MEUCIQ'))).toBe(false);
    expect(isPatchedDatabase(Buffer.from('not a database'))).toBe(false);
  });
});

describe('message attachment tags (#1798 M6)', () => {
  const msg = 'tenants/t1/documents/messages/s/c/a';
  it('a conversation attachment, and its derived files, carry the lifecycle tag with the scan result', () => {
    expect(tagSetFor(msg, 'clean')).toEqual([{ Key: 'scan', Value: 'clean' }, { Key: 'lifecycle', Value: 'conv-attachments' }]);
    expect(taggingStringFor(`${msg.replace('/a', '')}/derived/a/thumb.jpg`, 'clean')).toBe('scan=clean&lifecycle=conv-attachments');
    expect(taggingStringFor(msg, 'clean', { len: '5' })).toBe('scan=clean&lifecycle=conv-attachments&len=5');
  });

  it('a draft first-message file, its old versions and its derived copy carry the draft lifecycle tag (#2372)', () => {
    const draft = 'tenants/t1/documents/messages/s/drafts/a/original';
    expect(tagSetFor(draft, 'clean')).toEqual([{ Key: 'scan', Value: 'clean' }, { Key: 'lifecycle', Value: 'conv-drafts' }]);
    expect(tagSetFor(draft, 'superseded')).toEqual([{ Key: 'scan', Value: 'superseded' }, { Key: 'lifecycle', Value: 'conv-drafts' }]);
    expect(taggingStringFor('tenants/t1/documents/messages/s/drafts/a/derived/w96.jpg', 'clean')).toBe('scan=clean&lifecycle=conv-drafts');
    expect(tagSetFor('tenants/t1/documents/messages/s/c/a/original', 'clean')).toEqual([{ Key: 'scan', Value: 'clean' }, { Key: 'lifecycle', Value: 'conv-attachments' }]);
  });

  it('any other document gets the scan tag alone', () => {
    expect(tagSetFor('tenants/t1/documents/staff/x', 'infected')).toEqual([{ Key: 'scan', Value: 'infected' }]);
    expect(taggingStringFor('tenants/t1/documents/staff/x', 'clean')).toBe('scan=clean');
  });
});
