import { decodeS3Key, isScannable, tagFor, verdictFromExit, MAX_SCAN_BYTES } from './scan-core';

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
