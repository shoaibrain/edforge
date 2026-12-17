/** #1981 — offboarding rules: who may start, when deletion may run, the receipt. */
import {
  addDaysIso,
  auditText,
  canStartOver,
  deletionRefusal,
  isActiveOffboarding,
  parseRetentionDays,
  receiptText,
  startRefusal,
} from './offboarding-rules';

const exported = (deleteNotBefore: string) => ({
  state: 'exported' as const,
  deleteNotBefore,
  export: { exportId: 'x', bucket: 'b', archiveKey: 'k', manifestKey: 'm', sha256: 'abc', bytes: 1, rows: 2, documents: 3, createdAt: '2026-11-01T00:00:00.000Z' },
});
const NOW = new Date('2026-12-16T00:00:00Z');

describe('offboarding rules', () => {
  it('retention defaults to 30 days and stays within 1–365 whole days', () => {
    expect(parseRetentionDays(undefined)).toBe(30);
    expect(parseRetentionDays('7')).toBe(7);
    for (const bad of [0, -1, 1.5, 366, 'x']) expect(() => parseRetentionDays(bad)).toThrow(/retentionDays/);
    expect(addDaysIso('2026-12-01T00:00:00.000Z', 30)).toBe('2026-12-31T00:00:00.000Z');
  });

  it('only requested and exported are active', () => {
    expect(isActiveOffboarding('requested')).toBe(true);
    expect(isActiveOffboarding('exported')).toBe(true);
    expect(isActiveOffboarding('cancelled')).toBe(false);
    expect(isActiveOffboarding('deleted')).toBe(false);
    expect(isActiveOffboarding(undefined)).toBe(false);
  });

  it('starting on a production or untagged school needs confirmProduction and the exact school name', () => {
    const prod = { tenantTag: 'production', tenantName: 'Test School' };
    expect(startRefusal(undefined, true, 'x')).toMatch(/no identity METADATA/);
    expect(startRefusal(prod, false, 'Test School')).toMatch(/confirmProduction/);
    expect(startRefusal(prod, true, 'Test Schoo')).toMatch(/does not match/);
    expect(startRefusal(prod, true, undefined)).toMatch(/does not match/);
    expect(startRefusal(prod, true, ' Test School ')).toBeNull();
    expect(startRefusal({ tenantName: 'Test School' }, false, undefined)).toMatch(/confirmProduction/);
    expect(startRefusal({ tenantTag: '', tenantName: 'Test School' }, false, undefined)).toMatch(/confirmProduction/);
    expect(startRefusal({ tenantTag: 'production' }, true, 'x')).toMatch(/no name/);
    expect(startRefusal({ tenantTag: 'internal-dev' }, undefined, undefined)).toBeNull();
  });

  it('a new start may replace only a cancelled record', () => {
    expect(canStartOver(undefined)).toBe(true);
    expect(canStartOver({ state: 'cancelled' })).toBe(true);
    for (const state of ['requested', 'exported', 'deleted'] as const) expect(canStartOver({ state })).toBe(false);
  });

  describe('deletionRefusal', () => {
    it('production with no record, or a cancelled one, is refused', () => {
      expect(deletionRefusal(undefined, 'production', NOW)).toMatch(/no offboarding in progress/);
      expect(deletionRefusal(undefined, undefined, NOW)).toMatch(/no offboarding in progress/);
      expect(deletionRefusal(undefined, '', NOW)).toMatch(/no offboarding in progress/);
      expect(deletionRefusal({ state: 'cancelled' }, 'production', NOW)).toMatch(/no offboarding in progress/);
    });

    it('internal with no record or a cancelled one deletes as before', () => {
      expect(deletionRefusal(undefined, 'internal-dev', NOW)).toBeNull();
      expect(deletionRefusal({ state: 'cancelled' }, 'internal-dev', NOW)).toBeNull();
    });

    it('an unfinished export is refused for every tag', () => {
      expect(deletionRefusal({ state: 'requested' }, 'internal-dev', NOW)).toMatch(/export has not finished/);
      expect(deletionRefusal({ state: 'exported' }, 'production', NOW)).toMatch(/export has not finished/);
    });

    it('the retention window holds deletion until it ends, to the millisecond', () => {
      expect(deletionRefusal(exported('2026-12-16T00:00:00.001Z'), 'production', NOW)).toMatch(/retention window runs until/);
      expect(deletionRefusal(exported('2026-12-16T00:00:00.000Z'), 'production', NOW)).toBeNull();
      expect(deletionRefusal(exported('2026-12-01T00:00:00.000Z'), 'internal-dev', NOW)).toBeNull();
    });

    it('a deleted record lets a retried deprovision finish', () => {
      expect(deletionRefusal({ state: 'deleted' }, 'production', NOW)).toBeNull();
    });
  });

  it('the receipt carries counts and dates, no personal data', () => {
    const text = receiptText({
      tenantName: 'Test School',
      requestedAt: '2026-11-01T00:00:00.000Z',
      export: exported('2026-12-01T00:00:00.000Z').export,
      deletion: { deletedAt: '2026-12-16T00:00:00.000Z', usersDeleted: 4, itemsDeleted: { a: 10, b: 5 } },
    }, 'tenant-1');
    expect(text).toContain('School: Test School');
    expect(text).toContain('Sign-in accounts removed: 4');
    expect(text).toContain('Stored records and files removed: 15');
    expect(text).toContain('SHA-256 abc');
    expect(receiptText({ requestedAt: 'x' }, 't')).toContain('Deletion: not yet done');
  });

  it('audit text is single-line and bounded', () => {
    expect(auditText('a\nb', 'x')).toBe('a b');
    expect(auditText('', 'operator')).toBe('operator');
    expect(auditText('y'.repeat(300), 'x')).toHaveLength(200);
  });
});
