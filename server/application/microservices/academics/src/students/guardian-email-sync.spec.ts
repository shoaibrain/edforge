/**
 * CORE-13.B08 (DATA-13) — academics accepts only a signed, fresh
 * UserEmailChanged from identity and writes the new email to the guardian
 * entries carrying that user, on every linked student; the worker routes the
 * EventBridge event to it.
 */
import { Logger } from '@nestjs/common';
import { signDetail } from '@app/common-utils';
import { GuardianEmailSync, isUserEmailChangedEvent, verifyUserEmailChanged } from './guardian-email-sync';
import { createWorkerHandler } from '../worker';

const KEY = 'k';
const T = 'tenant-1';
const detail = (over: Record<string, unknown> = {}) => signDetail({ eventType: 'UserEmailChanged', timestamp: new Date().toISOString(), tenantId: T, userId: 'u1', email: 'New@example.test', ...over }, KEY);
const envelope = (d: unknown) => ({ source: 'edforge.identity-service', 'detail-type': 'UserEmailChanged', detail: d });
const g = (over: Record<string, unknown>) => ({ guardianId: 'g', firstName: 'G', lastName: 'One', relationship: 'mother', isPrimary: true, canPickup: true, hasPortalAccess: true, ...over });

function ddb(students: Record<string, unknown>) {
  const query = jest.fn().mockResolvedValue({ Items: Object.keys(students).map((studentId) => ({ studentId })) });
  return {
    getTableName: () => 'table',
    getSystemClient: () => ({ send: query }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => students[key.replace('STUDENT#', '')] ?? null),
    updateItem: jest.fn().mockResolvedValue({}),
    query,
  };
}

describe('guardian email sync (CORE-13.B08)', () => {
  beforeEach(() => { for (const l of ['log', 'warn'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('recognises only identity UserEmailChanged', () => {
    expect(isUserEmailChangedEvent(envelope({}))).toBe(true);
    expect(isUserEmailChangedEvent({ ...envelope({}), source: 'edforge.academics-service' })).toBe(false);
  });

  it.each([
    ['a changed email', { ...detail(), email: 'evil@example.test' }, 'tampered'],
    ['an old event', detail({ timestamp: '2020-01-01T00:00:00.000Z' }), 'expired'],
    ['no user', detail({ userId: '' }), 'malformed'],
  ])('%s is refused', (_n, d, reason) => {
    expect(verifyUserEmailChanged(d, KEY)).toEqual({ ok: false, reason });
  });

  it('updates the user\'s guardian entries on each linked student, conditioned on the version; others are untouched', async () => {
    const db = ddb({
      s1: { studentId: 's1', version: 3, guardians: [g({ userId: 'u1', email: 'old@example.test' }), g({ guardianId: 'g2', userId: 'u2', email: 'dad@example.test' })] },
      s2: { studentId: 's2', version: 1, guardians: [g({ userId: 'u1', email: 'new@example.test' })] },
    });
    await expect(new GuardianEmailSync(db as never, { JOB_CONTEXT_KEY: KEY }).handle(envelope(detail()))).resolves.toEqual({ students: 1 });
    expect(db.updateItem).toHaveBeenCalledTimes(1);
    const [, , key, , values, condition] = db.updateItem.mock.calls[0];
    expect(key).toBe('STUDENT#s1');
    expect(values[':g'].map((x: { email: string }) => x.email)).toEqual(['new@example.test', 'dad@example.test']);
    expect(values[':v']).toBe(3);
    expect(condition).toContain('#version = :v');
    const q = db.query.mock.calls[0][0] as { input?: { ExpressionAttributeValues: unknown }; params?: { ExpressionAttributeValues: unknown } };
    expect((q.input ?? q.params)!.ExpressionAttributeValues).toEqual({ ':t': T, ':p': 'GUARDIAN_LINK#u1#' });
  });

  it('the family the guardian pays for gets the new email in the same write as the contact', async () => {
    const rows: Record<string, unknown> = {
      'STUDENT#s1': { studentId: 's1', version: 1, guardians: [g({ userId: 'u1', contactId: 'c1', email: 'old@example.test' })] },
      'CONTACT#c1': { tenantId: T, entityKey: 'CONTACT#c1', contactId: 'c1', firstName: 'G', lastName: 'One', email: 'old@example.test', version: 2, isActive: true },
      'FAMILY#f1': { tenantId: T, entityKey: 'FAMILY#f1', familyId: 'f1', payerContactId: 'c1', version: 4, isActive: true },
    };
    const db = {
      getTableName: () => 'table',
      getSystemClient: () => ({ send: jest.fn().mockResolvedValue({ Items: [{ studentId: 's1' }] }) }),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
      queryGSI: jest.fn().mockResolvedValue({ items: [{ familyId: 'f1' }] }),
      updateItem: jest.fn().mockResolvedValue({}),
      transactWrite: jest.fn().mockResolvedValue(undefined),
    };
    await new GuardianEmailSync(db as never, { JOB_CONTEXT_KEY: KEY }).handle(envelope(detail()));
    const family = db.transactWrite.mock.calls[0][1].map((i: any) => i.Update).find((u: any) => u?.Key.entityKey === 'FAMILY#f1');
    expect(family.ExpressionAttributeValues[':f_primaryContact']).toEqual({ name: 'G One', email: 'new@example.test' });
    expect(family.ConditionExpression).toContain('payerContactId = :payer');
  });

  it('a forged event changes nothing; a missing key throws so it is retried', async () => {
    const db = ddb({ s1: { studentId: 's1', guardians: [g({ userId: 'u1', email: 'old@example.test' })] } });
    await expect(new GuardianEmailSync(db as never, { JOB_CONTEXT_KEY: KEY }).handle(envelope({ ...detail(), userId: 'u9' }))).resolves.toBe('refused');
    expect(db.updateItem).not.toHaveBeenCalled();
    await expect(new GuardianEmailSync(db as never, {}).handle(envelope(detail()))).rejects.toThrow('JOB_CONTEXT_KEY');
  });

  it('the worker routes the event to the sync', async () => {
    process.env.JOB_CONTEXT_KEY = KEY;
    const db = ddb({});
    const handler = createWorkerHandler({ getApp: async () => ({ get: () => db }) as never, logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as never });
    await expect(handler(envelope(detail()) as never)).resolves.toEqual({ batchItemFailures: [] });
    expect(db.query).toHaveBeenCalledTimes(1);
    delete process.env.JOB_CONTEXT_KEY;
  });
});
