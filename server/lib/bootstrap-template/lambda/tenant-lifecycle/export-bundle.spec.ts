/** #1981 — what a school export contains and how rows are written. */
import {
  REDACTED,
  assertSafeTenantId,
  cleanRecord,
  csvCell,
  entityTypeOf,
  isExportedEntityType,
  readme,
  toCsv,
  toJsonLines,
} from './export-bundle';

describe('export bundle', () => {
  it('accepts tenant ids that are safe in a key prefix only', () => {
    expect(assertSafeTenantId('0b1c2d3e-aaaa-4bbb-8ccc-1234567890ab')).toBe('0b1c2d3e-aaaa-4bbb-8ccc-1234567890ab');
    for (const bad of ['', 'ab', 'a/b', '../x', 'x/../../y', 'tenant 1', 'tenant*', '-lead', undefined, 42]) {
      expect(() => assertSafeTenantId(bad)).toThrow(/tenantId must/);
    }
  });

  it('keeps school records and leaves out credentials and plumbing', () => {
    for (const t of ['STUDENT', 'FAMILY', 'GUARDIAN_LINK', 'STAFF', 'INVOICE', 'PAYMENT', 'LEDGER_ENTRY', 'EXAM_SCORE', 'STUDENT_DOCUMENT', 'AUDIT_LOG', 'CREDENTIAL']) {
      expect(isExportedEntityType(t)).toBe(true);
    }
    for (const t of ['SESSION', 'PAYMENT_SESSION', 'LOGIN_REISSUE', 'CALENDAR_FEED_TOKEN', 'USER_INVITATION', 'IDEMPOTENCY_KEY', 'PAYMENT_IDEMPOTENCY',
      'REFUND_IDEMPOTENCY', 'OUTBOX', 'COUNTER', 'GATEWAY_CONFIG', 'PROMOTION_RULE_LOCK', 'AGREEMENT_ACTIVE_LOCK', 'FINANCE_ACTIVE_EXPORT', 'LOGIN_SEEN', 'ATTENDANCE_DAY_SHEET', 'ATTENDANCE_DAY_MARK']) {
      expect(isExportedEntityType(t)).toBe(false);
    }
  });

  it('names the type from entityType, else the key prefix, file-name safe', () => {
    expect(entityTypeOf({ entityType: 'STUDENT' })).toBe('STUDENT');
    expect(entityTypeOf({ entityKey: 'SCHOOL#s1#CONFIG' })).toBe('SCHOOL');
    expect(entityTypeOf({})).toBe('OTHER');
    expect(entityTypeOf({ entityType: '../x/y' })).toBe('___x_y');
  });

  it('drops storage keys and replaces secret values, nested ones too', () => {
    const row = cleanRecord({
      tenantId: 't1', entityKey: 'USER#1', gsi1pk: 'a', GSI2SK: 'b', gsi3_pk: 'c', ttl: 1,
      name: 'Asha', tokenHash: 'h', feedToken: 'tok', apiKey: 'k',
      settings: { webhookSecret: 's', color: 'red' }, tags: new Set(['x']), blank: null,
    });
    expect(row).toEqual({
      entityKey: 'USER#1', name: 'Asha', tokenHash: REDACTED, feedToken: REDACTED, apiKey: REDACTED,
      settings: { webhookSecret: REDACTED, color: 'red' }, tags: ['x'], blank: null,
    });
  });

  it('writes CSV that spreadsheets cannot run as formulas', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+977')).toBe(`'+977`);
    expect(csvCell('-5')).toBe(`'-5`);
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
    expect(csvCell(undefined)).toBe('');
  });

  it('puts every attribute in the header, entityKey first, with a BOM', () => {
    const csv = toCsv([{ name: 'A', entityKey: 'S#1' }, { entityKey: 'S#2', grade: 5 }]);
    expect(csv.startsWith('﻿entityKey,grade,name\r\n')).toBe(true);
    expect(csv).toContain('S#1,,A\r\n');
    expect(csv).toContain('S#2,5,\r\n');
  });

  it('writes one JSON record per line', () => {
    expect(toJsonLines([{ a: 1 }, { b: 'x' }])).toBe('{"a":1}\n{"b":"x"}\n');
    expect(toJsonLines([])).toBe('');
  });

  it('explains the archive in the README', () => {
    const text = readme({ tenantName: 'Test School', createdAt: '2026-12-16T00:00:00Z', purpose: 'offboarding' });
    expect(text).toContain('Test School');
    expect(text).toContain('closing this school account');
    expect(text).toContain('manifest.json');
  });
});
