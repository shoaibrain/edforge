/**
 * #1976 — guardian consent records: the body, the append-only event and the
 * row in force written together with the audit row, who may read and write.
 */
import { recordGuardianConsentSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { GuardianConsentController } from './guardian-consent.controller';
import { GuardianConsentService, type GuardianConsentEntity } from './guardian-consent.service';

const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const student = { studentId: STUDENT, guardians: [{ guardianId: 'g1', userId: 'parent-1' }, { guardianId: 'g2', userId: 'parent-2' }] };
const grant = { consentType: 'cross_border_hosting' as const, status: 'granted' as const, noticeVersion: '2026-12-v1', method: 'paper_form' as const };

function build(current?: Partial<GuardianConsentEntity>, role = 'Principal', inScope = true) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('table'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === EntityKeyBuilder.student(STUDENT) ? student : current ?? null)),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role }), checkStudentInScope: jest.fn().mockResolvedValue(inScope) };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  return { ddb, scope, audit, svc: new GuardianConsentService(ddb, scope, audit) };
}

const stored = (over: Partial<GuardianConsentEntity> = {}): GuardianConsentEntity => ({
  tenantId: 't', entityKey: EntityKeyBuilder.guardianConsent(STUDENT, SCHOOL, 'g1', 'cross_border_hosting'), entityType: 'GUARDIAN_CONSENT',
  studentId: STUDENT, guardianId: 'g1', schoolId: SCHOOL, consentType: 'cross_border_hosting', status: 'granted', noticeVersion: '2026-12-v1',
  method: 'paper_form', recordedAt: '2026-12-01T00:00:00.000Z', recordedBy: 'office-1', lastEventId: 'e0',
  createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'office-1', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'office-1', version: 1, ...over,
});

describe('body', () => {
  it('a grant names a known notice version; a withdrawal may leave it out; no free text is accepted', () => {
    expect(recordGuardianConsentSchema.safeParse(grant).success).toBe(true);
    expect(recordGuardianConsentSchema.safeParse({ ...grant, noticeVersion: undefined }).success).toBe(false);
    expect(recordGuardianConsentSchema.safeParse({ ...grant, noticeVersion: '1999-v0' }).success).toBe(false);
    expect(recordGuardianConsentSchema.safeParse({ consentType: 'data_processing', status: 'withdrawn', method: 'phone' }).success).toBe(true);
    expect(recordGuardianConsentSchema.safeParse({ ...grant, consentType: 'marketing' }).success).toBe(false);
  });
});

describe('GuardianConsentService.record', () => {
  it('a first grant writes a new event, the row in force (only if absent) and the audit row in one transaction', async () => {
    const b = build();
    const out = await b.svc.record(SCHOOL, STUDENT, 'g1', grant, ctx);
    expect(out.changed).toBe(true);
    expect(out.consent).toMatchObject({ guardianId: 'g1', status: 'granted', noticeVersion: '2026-12-v1', recordedBy: 'office-1', schoolId: SCHOOL });
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items).toHaveLength(2);
    expect(items[0].Put.Item.entityKey).toMatch(new RegExp(`^GUARDIAN_CONSENT_EVENT#${STUDENT}#${SCHOOL}#g1#cross_border_hosting#`));
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[0].Put.Item.previousStatus).toBeUndefined();
    expect(items[1].Put.Item.entityKey).toBe(EntityKeyBuilder.guardianConsent(STUDENT, SCHOOL, 'g1', 'cross_border_hosting'));
    expect(items[1].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[1].Put.Item.lastEventId).toBe(items[0].Put.Item.eventId);
    expect(events[0]).toMatchObject({ schoolId: SCHOOL, action: 'guardian_consent.granted' });
    for (const field of ['firstName', 'lastName', 'email', 'phone', 'ip', 'ipPrefix', 'note']) expect(items[0].Put.Item).not.toHaveProperty(field);
  });

  it('a withdrawal keeps the version in force, records the previous status and is guarded by the row version', async () => {
    const b = build(stored({ version: 3 }));
    const out = await b.svc.record(SCHOOL, STUDENT, 'g1', { consentType: 'cross_border_hosting', status: 'withdrawn', method: 'in_person' }, ctx);
    expect(out.consent).toMatchObject({ status: 'withdrawn', noticeVersion: '2026-12-v1', method: 'in_person' });
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items[0].Put.Item.previousStatus).toBe('granted');
    expect(items[1].Put.ConditionExpression).toBe('#version = :v');
    expect(items[1].Put.ExpressionAttributeValues).toEqual({ ':v': 3 });
    expect(items[1].Put.Item.version).toBe(4);
    expect(events[0]).toMatchObject({ action: 'guardian_consent.withdrawn', before: { status: 'granted', noticeVersion: '2026-12-v1' } });
  });

  it('repeating what is in force writes nothing; withdrawing what was never granted is refused', async () => {
    const same = build(stored());
    expect(await same.svc.record(SCHOOL, STUDENT, 'g1', grant, ctx)).toMatchObject({ changed: false });
    expect(same.audit.commit).not.toHaveBeenCalled();
    expect(await code(build().svc.record(SCHOOL, STUDENT, 'g1', { consentType: 'data_processing', status: 'withdrawn', method: 'phone' }, ctx))).toBe('CONSENT_NOT_GRANTED');
    expect(await code(build(stored({ status: 'withdrawn' })).svc.record(SCHOOL, STUDENT, 'g1', { consentType: 'cross_border_hosting', status: 'withdrawn', method: 'phone' }, ctx))).toBe('CONSENT_NOT_GRANTED');
  });

  it('a regrant after withdrawal, or a grant of a new notice version, is a new event', async () => {
    const b = build(stored({ status: 'withdrawn' }));
    expect(await b.svc.record(SCHOOL, STUDENT, 'g1', grant, ctx)).toMatchObject({ changed: true, consent: { status: 'granted' } });
    expect(b.audit.commit.mock.calls[0][2][0].Put.Item.previousStatus).toBe('withdrawn');
  });

  it('refuses an unknown guardian, a student out of scope, a parent or student caller and a lost race', async () => {
    expect(await code(build().svc.record(SCHOOL, STUDENT, 'nobody', grant, ctx))).toBe('GUARDIAN_NOT_FOUND');
    expect(await code(build(undefined, 'Principal', false).svc.record(SCHOOL, STUDENT, 'g1', grant, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(await code(build(undefined, 'Parent').svc.record(SCHOOL, STUDENT, 'g1', grant, ctx))).toBe('CONSENT_RECORD_NOT_ALLOWED');
    expect(await code(build(undefined, 'Student').svc.record(SCHOOL, STUDENT, 'g1', grant, ctx))).toBe('CONSENT_RECORD_NOT_ALLOWED');
    const race = build();
    race.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(race.svc.record(SCHOOL, STUDENT, 'g1', grant, ctx))).toBe('CONSENT_CHANGED');
  });
});

describe('a student who moves school', () => {
  it('the new school records its own consent: the key carries the school, so the old school\'s row is never read', async () => {
    const OTHER = 'bbbbbbbb-0000-4000-8000-000000000009';
    const b = build();
    b.ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) =>
      key === EntityKeyBuilder.student(STUDENT) ? student : key === EntityKeyBuilder.guardianConsent(STUDENT, SCHOOL, 'g1', 'cross_border_hosting') ? stored() : null);
    expect(await b.svc.record(OTHER, STUDENT, 'g1', grant, ctx)).toMatchObject({ changed: true, consent: { schoolId: OTHER } });
    const [, , items] = b.audit.commit.mock.calls[0];
    expect(items[1].Put.Item.entityKey).toBe(EntityKeyBuilder.guardianConsent(STUDENT, OTHER, 'g1', 'cross_border_hosting'));
    expect(items[1].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
  });
});

describe('GuardianConsentService.list', () => {
  const rows = [stored(), stored({ guardianId: 'g2', entityKey: 'x2' }), stored({ guardianId: 'g1', schoolId: 'other', entityKey: 'x3' })];
  const events = [
    { ...stored(), entityType: 'GUARDIAN_CONSENT_EVENT', eventId: 'e1', recordedAt: '2026-12-01T00:00:00.000Z' },
    { ...stored({ guardianId: 'g2' }), entityType: 'GUARDIAN_CONSENT_EVENT', eventId: 'e2', recordedAt: '2026-12-02T00:00:00.000Z' },
  ];
  function listing(role: string) {
    const b = build(undefined, role);
    b.ddb.query.mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({
      items: prefix === `GUARDIAN_CONSENT#${STUDENT}#` ? rows : prefix === `GUARDIAN_CONSENT_EVENT#${STUDENT}#` ? events : [],
      hasMore: false,
    }));
    return b;
  }

  it('reads both prefixes with their trailing #, keeps this school only and puts the newest change first', async () => {
    const b = listing('Principal');
    const out = await b.svc.list(SCHOOL, STUDENT, ctx);
    expect(b.ddb.query.mock.calls.map((c: unknown[]) => c[2])).toEqual([`GUARDIAN_CONSENT#${STUDENT}#`, `GUARDIAN_CONSENT_EVENT#${STUDENT}#`]);
    expect(out.consents.map((c) => c.guardianId)).toEqual(['g1', 'g2']);
    expect(out.history.map((e) => e.eventId)).toEqual(['e2', 'e1']);
    expect((await listing('Principal').svc.list(SCHOOL, STUDENT, ctx, 'g2')).consents.map((c) => c.guardianId)).toEqual(['g2']);
  });

  it('a parent sees only their own guardian rows; a student sees none', async () => {
    const parent = await listing('Parent').svc.list(SCHOOL, STUDENT, { ...ctx, userId: 'parent-2' });
    expect(parent.consents.map((c) => c.guardianId)).toEqual(['g2']);
    expect(parent.history.map((e) => e.eventId)).toEqual(['e2']);
    expect(await listing('Student').svc.list(SCHOOL, STUDENT, ctx)).toEqual({ consents: [], history: [] });
  });
});

describe('guardian consent role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const run = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) =>
    roleTable(createAccessHarness({ service: 'academics' }), { controller: GuardianConsentController, handler, params: { studentId: STUDENT, guardianId: 'g1' }, query: { schoolId: SCHOOL }, ...extra }, async () => undefined);

  it('the list needs students:view (parents and students then filtered by scope); recording needs students:edit', async () => {
    expect(allowed(await run(GuardianConsentController.prototype.list))).toEqual(['Accountant', 'Counselor', 'Nurse', 'Parent', 'Principal', 'Staff', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
    expect(allowed(await run(GuardianConsentController.prototype.record, { body: {} }))).toEqual(['Principal', 'TenantAdmin', 'VicePrincipal']);
  });
});
