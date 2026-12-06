import * as fs from 'fs';
import * as path from 'path';
import { EVENT_REGISTRY, validateEvent } from '@aibrains/shared-types';

/**
 * FIN-9.6 — no finance eventType reaches EventBridge without a registry
 * schema, except the remaining legacy types not yet migrated (they log a WARN
 * and are emitted unvalidated). The list below only shrinks: a new eventType
 * with no schema fails, and so does a listed one that gains a schema and is
 * not removed here.
 *
 * #469 registered the five family-billing lifecycle events:
 *   AgreementCreated, AgreementActivated, InvoiceGenerated,
 *   InvoiceStatusChanged, PaymentCompleted.
 */
const UNREGISTERED_TRACKED_BY_469 = [
  'AgreementCancelled',
  'AgreementVersioned',
  'BillingAccountCreated',
  'FeeStructureCreated',
  'FeeStructureUpdated',
  'FeeStructureVersioned',
  'PaymentFailed',
  'RefundProcessed',
];

const SRC = path.resolve(__dirname, '../..');
const EMITTER = path.join(__dirname, 'finance-events.service.ts');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') && !e.name.endsWith('.spec-helper.ts') ? [p] : [];
  });
}

function emittedEventTypes(): string[] {
  const text = fs.readFileSync(EMITTER, 'utf8');
  return [...new Set([...text.matchAll(/eventType:\s*'([^']+)'/g)].map((m) => m[1]))].sort();
}

describe('finance domain events vs EVENT_REGISTRY (FIN-9.6, #469)', () => {
  const registered = new Set(Object.keys(EVENT_REGISTRY));

  it('every eventType goes through FinanceEventsService, so reading it covers the module', () => {
    const others = sourceFiles(SRC)
      .filter((f) => f !== EMITTER)
      .filter((f) => /\.publish(Validated)?Event\(|PutEventsCommand/.test(fs.readFileSync(f, 'utf8')));
    expect(others.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it('reads the emitter: every publishEvent call names a literal eventType', () => {
    const text = fs.readFileSync(EMITTER, 'utf8');
    const calls = (text.match(/this\.publish(Validated)?Event\(/g) ?? []).length;
    expect(calls).toBeGreaterThan(0);
    expect((text.match(/eventType:\s*'[^']+'/g) ?? []).length).toBe(calls);
  });

  it('a finance eventType with no registry schema fails here unless #469 tracks it', () => {
    const unregistered = emittedEventTypes().filter((t) => !registered.has(t));
    expect(unregistered.filter((t) => !UNREGISTERED_TRACKED_BY_469.includes(t))).toEqual([]);
  });

  it('the #469 list only shrinks: a type that gained a schema, or is no longer emitted, comes off it', () => {
    const emitted = new Set(emittedEventTypes());
    expect(UNREGISTERED_TRACKED_BY_469.filter((t) => registered.has(t) || !emitted.has(t))).toEqual([]);
  });

  it('validates payloads for all five family-billing finance event types (#469)', () => {
    const base = { timestamp: '2026-09-06T12:00:00.000Z', tenantId: 'ten-1', schoolId: 'sch-1' };
    const samples = [
      { ...base, eventType: 'AgreementCreated', agreementId: 'agr-1', title: '2083 Family Plan' },
      { ...base, eventType: 'AgreementActivated', agreementId: 'agr-1', studentIds: ['stu-1', 'stu-2'] },
      { ...base, eventType: 'InvoiceGenerated', invoiceId: 'inv-1', invoiceNumber: 'INV-001', studentId: 'stu-1', grandTotal: 15000 },
      { ...base, eventType: 'InvoiceStatusChanged', invoiceId: 'inv-1', previousStatus: 'draft', newStatus: 'issued' },
      { ...base, eventType: 'PaymentCompleted', paymentId: 'pay-1', invoiceId: 'inv-1', amount: 15000, gateway: 'manual' },
      { ...base, eventType: 'PaymentCompleted', paymentId: 'pay-2', invoiceId: null, amount: 30000, gateway: 'cash' },
    ];
    for (const sample of samples) {
      const result = validateEvent(sample);
      expect(result.success).toBe(true);
    }
  });
});
