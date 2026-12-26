/**
 * ACAD-9.B02 (#1251.2) — texts to the guardians of absent students: the
 * bodies, the flag gate, the template requirement, every suppression rule in
 * order, idempotent retries, consents bound to a number, and the role table.
 * The transaction is proven over DynamoDB Local (absence-texts.integration.spec.ts).
 */
import { recordMessageConsentSchema, sendAbsenceTextSchema, updateAbsenceTemplateSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { unknownFields } from '../common/dto/strict-body';
import { GuardianMessagesController } from './guardian-messages.controller';
import { AbsenceTextsService } from './absence-texts.service';
import { sendIdFor } from './messaging-common';
import { SmsWalletService } from './sms-wallet.service';

const DATE = '2026-11-20';
const REQ = '22222222-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const flags = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: mode } }); };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const sid = (n: number) => `33333333-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEMPLATE = { schoolId: SCHOOL, language: 'ne-NP', body: '{studentFirstName} was absent on {date}.', version: 2, approvedBy: 'head-1', approvedAt: '2026-11-01T00:00:00.000Z' };

type Built = ReturnType<typeof build>;
function build(opts: { students?: any[]; attendance?: any[]; consents?: any[]; template?: any; existing?: any; inScope?: (id: string) => boolean; single?: any; staffRole?: string } = {}) {
  const byPrefix = (key: string) => {
    if (key.startsWith('STUDENT#')) return opts.students ?? [];
    if (key.startsWith('SCH_ATTEND#')) return opts.attendance ?? [];
    if (key.startsWith('MESSAGE_CONSENT#')) return opts.consents ?? [];
    return [];
  };
  const ddb: any = {
    getSystemClient: () => ({}),
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'table',
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => (keys.length ? byPrefix(keys[0].entityKey) : [])),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('ABSENCE_TEMPLATE#')) return opts.template === undefined ? TEMPLATE : opts.template;
      if (key.startsWith('MESSAGE_SEND#')) return opts.existing ?? null;
      if (key.startsWith('STUDENT#')) return (opts.students ?? []).find((s) => key === `STUDENT#${s.studentId}`) ?? null;
      if (key.startsWith('MESSAGE_CONSENT#')) return opts.single ?? null;
      return null;
    }),
    query: jest.fn().mockResolvedValue({ items: opts.consents ?? [], hasMore: false }),
  };
  const dataScope: any = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL }),
    checkStudentInScope: jest.fn(async (_s: unknown, id: string) => (opts.inScope ? opts.inScope(id) : true)),
  };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const role = opts.staffRole ?? 'admin_staff';
  const identity: any = {
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: 'st-1', failed: false }),
    getStaffIfExists: jest.fn().mockResolvedValue({ staffId: 'st-1', role, employmentStatus: 'active', primarySchoolId: SCHOOL, schoolAssignments: [{ schoolId: SCHOOL, isPrimary: true, role }] }),
  };
  return { svc: new AbsenceTextsService(ddb, dataScope, audit, new SmsWalletService(ddb), identity), ddb, audit, identity };
}

const guardian = (extra: Record<string, unknown> = {}) => ({ guardianId: 'g-1', relationship: 'mother', firstName: 'A', lastName: 'B', phone: '+977 980-1234567', isPrimary: true, hasPortalAccess: false, canPickup: true, ...extra });
const student = (n: number, guardians: unknown[] = [guardian()]) => ({ studentId: sid(n), firstName: `S${n}`, guardians });
const absent = (n: number, extra: Record<string, unknown> = {}) => ({ studentId: sid(n), schoolId: SCHOOL, date: DATE, status: 'absent', ...extra });

/** The digest the service stores for a granted consent, taken from a real consent write. */
async function grantedConsent(n: number, phone = '+977 980-1234567') {
  flags('on');
  const b = build({ students: [student(n, [guardian({ phone })])] });
  await b.svc.recordConsent({ schoolId: SCHOOL, studentId: sid(n), guardianId: 'g-1', channel: 'sms', status: 'granted', evidence: { method: 'signed_form' } }, ctx);
  return b.audit.commit.mock.calls[0][2][0].Put.Item;
}

it('holds back a guardian marked no contact on a sibling', async () => {
  flags('on');
  const sibling = { studentId: 'sibling', guardians: [guardian({ guardianId: 'g-9', contactRestricted: true })] };
  const { svc, ddb } = build({ students: [student(1)], attendance: [absent(1)] });
  ddb.query.mockResolvedValue({ items: [student(1), sibling] });
  const res = await svc.send({ schoolId: SCHOOL, date: DATE, studentIds: [sid(1)], dryRun: true }, ctx);
  expect(res.recipients[0]).toMatchObject({ status: 'suppressed', reason: 'contact_restricted' });
});

describe('absence text bodies', () => {
  it('a send names a school, a day and 1–200 students; unknown fields are named', () => {
    expect(sendAbsenceTextSchema.safeParse({ schoolId: SCHOOL, date: DATE, studentIds: [sid(1)] }).success).toBe(true);
    expect(sendAbsenceTextSchema.safeParse({ schoolId: SCHOOL, date: '20-11-2026', studentIds: [sid(1)] }).success).toBe(false);
    expect(sendAbsenceTextSchema.safeParse({ schoolId: SCHOOL, date: DATE, studentIds: [] }).success).toBe(false);
    expect(unknownFields(sendAbsenceTextSchema, { schoolId: SCHOOL, date: DATE, studentIds: [sid(1)], phone: 'x' })).toEqual(['phone']);
  });

  it('a template has a language tag and only the known placeholders; a consent needs evidence', () => {
    expect(updateAbsenceTemplateSchema.safeParse({ language: 'ne-NP', body: '{studentFirstName} absent {date}' }).success).toBe(true);
    expect(updateAbsenceTemplateSchema.safeParse({ language: 'ne-NP', body: 'Dear {guardianName}' }).success).toBe(false);
    expect(updateAbsenceTemplateSchema.safeParse({ language: 'Nepali', body: 'x' }).success).toBe(false);
    expect(recordMessageConsentSchema.safeParse({ schoolId: SCHOOL, studentId: sid(1), guardianId: 'g', channel: 'sms', status: 'granted' }).success).toBe(false);
    expect(recordMessageConsentSchema.safeParse({ schoolId: SCHOOL, studentId: sid(1), guardianId: 'g', channel: 'email', status: 'granted', evidence: { method: 'portal' } }).success).toBe(false);
  });
});

describe('AbsenceTextsService.send', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const body = (ids: number[], extra: Record<string, unknown> = {}) => ({ schoolId: SCHOOL, date: DATE, studentIds: ids.map(sid), ...extra });

  it('is refused while acadAbsenceTexts is off (a dry run answers), and without an approved template', async () => {
    flags('off');
    expect(await code(build().svc.send(body([1]), ctx))).toBe('ABSENCE_TEXTS_DISABLED');
    expect((await build({ students: [student(1)], attendance: [absent(1)] }).svc.send(body([1], { dryRun: true }), ctx)).dryRun).toBe(true);
    flags('on');
    expect(await code(build({ template: null }).svc.send(body([1]), ctx))).toBe('ABSENCE_TEMPLATE_REQUIRED');
  });

  it('gives every student an outcome: the rules hold back all but the consented primary guardian, and that one is not sent (no SMS service)', async () => {
    const consent1 = await grantedConsent(1);
    const consentChanged = await grantedConsent(8, '9800000000');
    flags('on');
    const students = [
      student(1),
      student(2),
      student(3, [guardian({ isPrimary: false })]),
      student(4, [guardian({ contactRestricted: true })]),
      student(5, [guardian({ phone: '12' })]),
      student(6),
      student(7),
      student(8),
    ];
    const attendance = [absent(1), absent(2, { status: 'present' }), absent(3), absent(4), absent(5), absent(6), absent(7), absent(8)];
    const consents = [consent1, { ...consent1, studentId: sid(7), status: 'withdrawn' }, consentChanged];
    const { svc, audit } = build({ students, attendance, consents });
    const res = await svc.send(body([1, 2, 3, 4, 5, 6, 7, 8]), ctx);
    expect(res.recipients.map((r) => [r.studentId.slice(-1), r.status, r.reason])).toEqual([
      ['1', 'not_sent', 'channel_unavailable'],
      ['2', 'suppressed', 'not_absent'],
      ['3', 'suppressed', 'no_primary_guardian'],
      ['4', 'suppressed', 'contact_restricted'],
      ['5', 'suppressed', 'no_phone'],
      ['6', 'suppressed', 'no_consent'],
      ['7', 'suppressed', 'consent_withdrawn'],
      ['8', 'suppressed', 'consent_phone_changed'],
    ]);
    expect(res).toMatchObject({ counts: { delivered: 0, suppressed: 7, notSent: 1 }, template: { language: 'ne-NP', templateVersion: 2 }, dryRun: false });
    expect(res.recipients[2].guardianId).toBeUndefined();
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items).toHaveLength(1);
    expect(items[0].Put.Item).toMatchObject({ entityType: 'MESSAGE_SEND', kind: 'guardian_absence', date: DATE });
    expect(events[0]).toMatchObject({ action: 'ABSENCE_TEXT_SENT', after: { studentCount: 8, templateVersion: 2 } });
    expect(JSON.stringify(items[0].Put.Item)).not.toMatch(/1234567|"S1"|mother|firstName/);
  });

  it('an absence at another school does not count; out-of-scope and unknown students are refused', async () => {
    flags('on');
    const res = await build({ students: [student(1)], attendance: [absent(1, { schoolId: 'other' })] }).svc.send(body([1]), ctx);
    expect(res.recipients[0]).toMatchObject({ status: 'suppressed', reason: 'not_absent' });
    expect(await code(build({ students: [student(1), student(2)], inScope: (id) => id === sid(1) }).svc.send(body([1, 2]), ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(await code(build({ students: [student(1)] }).svc.send(body([1, 2]), ctx))).toBe('STUDENT_NOT_FOUND');
  });

  it('queues only the absent students\' families on WhatsApp from one outbox item in the send transaction, when asked and the flag is on', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: 'on', acadWhatsappQueue: 'on' } });
    const students = [student(1), student(2), student(3, [])];
    const attendance = [absent(1), absent(3)];
    const asked = build({ students, attendance });
    await asked.svc.send(body([1, 2, 3], { whatsapp: true }), ctx);
    const items = asked.audit.commit.mock.calls[0][2];
    const jobs = items.filter((i: any) => i.Put?.Item?.entityType === 'OUTBOX').map((i: any) => i.Put.Item);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: 'ABSENCE_WHATSAPP_QUEUE', payload: { schoolId: SCHOOL, date: DATE, studentIds: [sid(1)] } });
    expect(JSON.stringify(jobs[0])).not.toContain('S1 was absent');

    const outboxCount = async (extra: Record<string, unknown>, mode = 'on') => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: 'on', acadWhatsappQueue: mode } });
      const b = build({ students, attendance });
      await b.svc.send(body([1, 2, 3], extra), ctx);
      return (b.audit.commit.mock.calls[0]?.[2] ?? []).filter((i: any) => i.Put?.Item?.entityType === 'OUTBOX').length;
    };
    expect(await outboxCount({})).toBe(0);
    expect(await outboxCount({ whatsapp: true, dryRun: true })).toBe(0);
    expect(await outboxCount({ whatsapp: true }, 'off')).toBe(0);
  });

  it.each(['on', 'off'])('charges nothing for a WhatsApp send to a family with SMS consent, wallet %s: there is no SMS provider', async (wallet) => {
    const consent = await grantedConsent(1);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: 'on', acadWhatsappQueue: 'on', acadSmsWallet: wallet, smsPricePaisaPerSegment: '120' } });
    const b = build({ students: [student(1)], attendance: [absent(1)], consents: [consent] });
    const res = await b.svc.send(body([1], { whatsapp: true }), ctx);
    expect(res.recipients[0]).toMatchObject({ channel: 'sms', status: 'not_sent', reason: 'channel_unavailable' });
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items.map((i: any) => i.Put?.Item?.entityType ?? Object.keys(i)[0])).toEqual(['MESSAGE_SEND', 'OUTBOX']);
    expect(events[0].after.smsCharge).toBeUndefined();
    expect(b.ddb.getItem.mock.calls.some(([, , key]: [unknown, unknown, string]) => key.startsWith('SMS_WALLET'))).toBe(false);
  });

  it('a retry with the same requestId returns the first send', async () => {
    flags('on');
    const sendId = sendIdFor('t', SCHOOL, 'guardian_absence', REQ);
    const earlier = { kind: 'guardian_absence', sendId, schoolId: SCHOOL, date: DATE, template: { language: 'ne-NP', templateVersion: 2 }, recipients: [], counts: { delivered: 0, suppressed: 0, notSent: 0 }, sentAt: 'x', sentBy: 'head-1' };
    const b: Built = build({ existing: earlier });
    expect(await b.svc.send(body([1], { requestId: REQ }), ctx)).toMatchObject({ sendId, sentAt: 'x' });
    expect(b.audit.commit).not.toHaveBeenCalled();
    expect(await code(build({ existing: { ...earlier, kind: 'staff' } }).svc.get(SCHOOL, sendId, ctx))).toBe('MESSAGE_SEND_NOT_FOUND');
  });

  it('Q71: formats {date} in Bikram Sambat for PABSON WhatsApp outbox while keeping GENERIC as ISO', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: 'on', acadWhatsappQueue: 'on' } });
    const students = [student(1)];
    const attendance = [absent(1)];

    const pabson = build({ students, attendance });
    pabson.svc.tenantMetadata = { getArchetype: jest.fn().mockResolvedValue('PABSON') };
    await pabson.svc.send(body([1], { whatsapp: true }), ctx);
    const pabsonJob = pabson.audit.commit.mock.calls[0][2].find((i: any) => i.Put?.Item?.entityType === 'OUTBOX').Put.Item;
    expect(pabsonJob.payload.date).toBe(DATE);
    expect(pabsonJob.payload.displayDate).toMatch(/^2083-08-\d{2}$/);

    const generic = build({ students, attendance });
    generic.svc.tenantMetadata = { getArchetype: jest.fn().mockResolvedValue('GENERIC') };
    await generic.svc.send(body([1], { whatsapp: true }), ctx);
    const genericJob = generic.audit.commit.mock.calls[0][2].find((i: any) => i.Put?.Item?.entityType === 'OUTBOX').Put.Item;
    expect(genericJob.payload.date).toBe(DATE);
    expect(genericJob.payload.displayDate).toBeUndefined();
  });
});

describe('templates and consents', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('saving the template approves it as the saver, bound to the version read', async () => {
    flags('off');
    expect(await code(build().svc.saveTemplate(SCHOOL, { language: 'ne-NP', body: 'x' }, ctx))).toBe('ABSENCE_TEXTS_DISABLED');
    flags('on');
    const { svc, audit } = build();
    expect(await svc.saveTemplate(SCHOOL, { language: 'en', body: '{studentFirstName} absent {date}' }, ctx)).toMatchObject({ templateVersion: 3, approvedBy: 'head-1', language: 'en' });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put).toMatchObject({ ConditionExpression: '#v = :v', ExpressionAttributeValues: { ':v': 2 } });
    expect(events[0]).toMatchObject({ action: 'ABSENCE_TEMPLATE_APPROVED', before: { language: 'ne-NP' }, after: { language: 'en' } });
    expect(await code(build({ template: null }).svc.template(SCHOOL, ctx))).toBe('ABSENCE_TEMPLATE_NOT_FOUND');
  });

  it('a school the student left cannot record their consent', async () => {
    flags('on');
    const moved = { ...student(1), primarySchoolId: 'school-new' };
    const b = build({ students: [moved] });
    expect(await code(b.svc.recordConsent({ schoolId: SCHOOL, studentId: sid(1), guardianId: 'g-1', channel: 'sms', status: 'granted', evidence: { method: 'signed_form' } }, ctx))).toBe('STUDENT_NOT_AT_SCHOOL');
    expect(b.audit.commit).not.toHaveBeenCalled();
    const here = build({ students: [{ ...student(1), primarySchoolId: SCHOOL }] });
    await here.svc.recordConsent({ schoolId: SCHOOL, studentId: sid(1), guardianId: 'g-1', channel: 'sms', status: 'granted', evidence: { method: 'signed_form' } }, ctx);
    expect(here.audit.commit).toHaveBeenCalled();
  });

  it('a tenant admin, and a student with no primary school stored, see every consent row', async () => {
    const here = await grantedConsent(1);
    const there = { ...here, entityKey: `MESSAGE_CONSENT#${sid(1)}#g-1#whatsapp`, channel: 'whatsapp', schoolId: 'school-new' };
    const moved = { ...student(1), primarySchoolId: 'school-new' };
    const asAdmin = await build({ students: [moved], consents: [here, there] }).svc.consents(SCHOOL, sid(1), { ...ctx, role: 'TenantAdmin' });
    expect(asAdmin.items.map((c: any) => c.channel)).toEqual(['sms', 'whatsapp']);
    const noPrimary = await build({ students: [student(1)], consents: [here, there] }).svc.consents(SCHOOL, sid(1), ctx);
    expect(noPrimary.items.map((c: any) => c.channel)).toEqual(['sms', 'whatsapp']);
  });

  it('a school the student left sees only the consent it recorded; the current school sees all of it', async () => {
    const here = await grantedConsent(1);
    const there = { ...here, entityKey: `MESSAGE_CONSENT#${sid(1)}#g-1#whatsapp`, channel: 'whatsapp', schoolId: 'school-new' };
    const moved = { ...student(1), primarySchoolId: 'school-new' };
    const atOld = await build({ students: [moved], consents: [here, there] }).svc.consents(SCHOOL, sid(1), ctx);
    expect(atOld.items.map((c: any) => c.channel)).toEqual(['sms']);
    const stayed = { ...student(1), primarySchoolId: SCHOOL };
    const atCurrent = await build({ students: [stayed], consents: [here, there] }).svc.consents(SCHOOL, sid(1), ctx);
    expect(atCurrent.items.map((c: any) => c.channel)).toEqual(['sms', 'whatsapp']);
  });

  it('a consent is bound to the guardian\'s number by a digest, never the number; a later number no longer counts', async () => {
    const row = await grantedConsent(1);
    expect(row).toMatchObject({ entityKey: `MESSAGE_CONSENT#${sid(1)}#g-1#sms`, status: 'granted', evidence: { method: 'signed_form' } });
    expect(row.phoneDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain('1234567');
    expect((await build({ students: [student(1)], consents: [row] }).svc.consents(SCHOOL, sid(1), ctx)).items[0]).toMatchObject({ coversCurrentPhone: true, status: 'granted' });
    expect((await build({ students: [student(1, [guardian({ phone: '9811111111' })])], consents: [row] }).svc.consents(SCHOOL, sid(1), ctx)).items[0].coversCurrentPhone).toBe(false);
  });

  it('consent needs a guardian on the student with a phone; a withdrawal needs none; changes are audited', async () => {
    flags('on');
    const rec = (extra: Record<string, unknown> = {}) => ({ schoolId: SCHOOL, studentId: sid(1), guardianId: 'g-1', channel: 'sms' as const, status: 'granted' as const, evidence: { method: 'in_person' as const }, ...extra });
    expect(await code(build({ students: [student(1)] }).svc.recordConsent(rec({ guardianId: 'g-9' }), ctx))).toBe('GUARDIAN_NOT_FOUND');
    expect(await code(build({ students: [student(1, [guardian({ phone: undefined })])] }).svc.recordConsent(rec(), ctx))).toBe('GUARDIAN_PHONE_REQUIRED');
    const { svc, audit } = build({ students: [student(1, [guardian({ phone: undefined })])], single: { status: 'granted', evidence: { method: 'signed_form' }, version: 1, createdAt: 'a', createdBy: 'x' } });
    expect(await svc.recordConsent(rec({ status: 'withdrawn' }), ctx)).toMatchObject({ status: 'withdrawn', coversCurrentPhone: false });
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'MESSAGE_CONSENT_RECORDED', before: { status: 'granted' }, after: { status: 'withdrawn', method: 'in_person' } });
    expect(await code(build({ students: [student(1)], inScope: () => false }).svc.recordConsent(rec(), ctx))).toBe('STUDENT_NOT_IN_SCOPE');
  });
});

describe('guardian messages role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const run = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) =>
    roleTable(createAccessHarness({ service: 'academics' }), { controller: GuardianMessagesController, handler, query: { schoolId: SCHOOL }, ...extra }, async () => undefined);

  it('every route needs students:edit (school leaders): guardian contact and consent', async () => {
    const leaders = ['Principal', 'TenantAdmin', 'VicePrincipal'];
    expect(allowed(await run(GuardianMessagesController.prototype.sendAbsence, { query: {}, body: { schoolId: SCHOOL, date: DATE, studentIds: [sid(1)] } }))).toEqual(leaders);
    expect(allowed(await run(GuardianMessagesController.prototype.getAbsenceSend, { params: { sendId: 'm' } }))).toEqual(leaders);
    expect(allowed(await run(GuardianMessagesController.prototype.getTemplate))).toEqual(leaders);
    expect(allowed(await run(GuardianMessagesController.prototype.saveTemplate, { body: { language: 'ne-NP', body: 'x' } }))).toEqual(leaders);
    expect(allowed(await run(GuardianMessagesController.prototype.consents, { query: { schoolId: SCHOOL, studentId: sid(1) } }))).toEqual(leaders);
    expect(allowed(await run(GuardianMessagesController.prototype.recordConsent, { query: {}, body: { schoolId: SCHOOL, studentId: sid(1), guardianId: 'g', channel: 'sms', status: 'granted', evidence: { method: 'portal' } } }))).toEqual(leaders);
  });
});

describe('absence notes with acadAbsenceQueueRoles on (#2373)', () => {
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: 'on', acadWhatsappQueue: 'on', acadAbsenceQueueRoles: 'on' } }); };
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const body = (ids: number[], extra: Record<string, unknown> = {}) => ({ schoolId: SCHOOL, date: DATE, studentIds: ids.map(sid), ...extra });
  const as = (b: Built, role: string, studentIds?: string[]) => {
    (b.svc as any).dataScope.resolveScope.mockResolvedValue({ type: studentIds ? 'section' : 'school', schoolId: SCHOOL, role, ...(studentIds && { studentIds }) });
    return b;
  };
  const withRegister = (b: Built, final: number[]) => {
    const finalFor = jest.fn().mockResolvedValue(new Set(final.map(sid)));
    b.svc.register = { finalFor };
    return { ...b, finalFor };
  };

  it('the office sends; the principal, vice principal and a teacher cannot, dry run included', async () => {
    on();
    for (const role of ['Staff', 'TenantAdmin']) {
      const b = withRegister(as(build({ students: [student(1)], attendance: [absent(1)] }), role), [1]);
      expect((await b.svc.send(body([1]), ctx)).sendId).toBeDefined();
    }
    for (const role of ['Principal', 'VicePrincipal', 'Teacher', 'Accountant']) {
      const b = withRegister(as(build({ students: [student(1)], attendance: [absent(1)] }), role, role === 'Teacher' ? [sid(1)] : undefined), [1]);
      expect(await code(b.svc.send(body([1]), ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
      expect(await code(b.svc.send(body([1], { dryRun: true }), ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
      expect(b.audit.commit).not.toHaveBeenCalled();
    }
  });

  it('a Staff member who is not office staff neither sends nor reads; admin staff send', async () => {
    on();
    const existing = { kind: 'guardian_absence', sendId: 'm', schoolId: SCHOOL, date: DATE, template: { language: 'ne-NP', templateVersion: 2 }, recipients: [], counts: { delivered: 0, suppressed: 0, notSent: 0 }, sentAt: 'x', sentBy: 'office-1' };
    for (const staffRole of ['contractor', 'it_staff', 'librarian', 'support_staff']) {
      const b = withRegister(as(build({ students: [student(1)], attendance: [absent(1)], existing, staffRole }), 'Staff'), [1]);
      expect(await code(b.svc.send(body([1]), ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
      expect(await code(b.svc.send(body([1], { dryRun: true }), ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
      expect(await code(b.svc.get(SCHOOL, 'm', ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
      expect(await code(b.svc.template(SCHOOL, ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
      expect(b.audit.commit).not.toHaveBeenCalled();
      expect(b.finalFor).not.toHaveBeenCalled();
    }
    const office = withRegister(as(build({ students: [student(1)], attendance: [absent(1)], staffRole: 'admin_staff' }), 'Staff'), [1]);
    expect((await office.svc.send(body([1]), ctx)).sendId).toBeDefined();
    expect(office.identity.getOwnStaffId).toHaveBeenCalledWith('head-1', ctx);
    expect(office.identity.getStaffIfExists).toHaveBeenCalledWith('st-1', ctx);
  });

  it('holds back a student whose register is not final and keeps their family off the WhatsApp queue', async () => {
    on();
    const b = withRegister(as(build({ students: [student(1), student(2), student(3)], attendance: [absent(1), absent(2), absent(3, { status: 'present' })] }), 'Staff'), [1]);
    const res = await b.svc.send(body([1, 2, 3], { whatsapp: true }), ctx);
    expect(res.recipients.map((r) => [r.studentId.slice(-1), r.reason])).toEqual([['1', 'no_consent'], ['2', 'register_not_final'], ['3', 'not_absent']]);
    expect(b.finalFor).toHaveBeenCalledWith(expect.anything(), SCHOOL, DATE, [sid(1), sid(2)], ctx);
    const job = b.audit.commit.mock.calls[0][2].find((i: any) => i.Put?.Item?.entityType === 'OUTBOX').Put.Item;
    expect(job.payload.studentIds).toEqual([sid(1)]);
  });

  it('with the switch off, the register is not read and every absence is eligible, as before', async () => {
    flags('on');
    const b = withRegister(build({ students: [student(1)], attendance: [absent(1)] }), []);
    const res = await b.svc.send(body([1]), ctx);
    expect(res.recipients[0].reason).toBe('no_consent');
    expect(b.finalFor).not.toHaveBeenCalled();
  });

  it('a teacher reads a send cut to their own students; the leaders read all of it; only the office and leaders read the template', async () => {
    on();
    const recipients = [
      { studentId: sid(1), channel: 'sms', status: 'suppressed', reason: 'no_consent' },
      { studentId: sid(2), channel: 'sms', status: 'not_sent', reason: 'channel_unavailable' },
    ];
    const existing = { kind: 'guardian_absence', sendId: 'm', schoolId: SCHOOL, date: DATE, template: { language: 'ne-NP', templateVersion: 2 }, recipients, counts: { delivered: 0, suppressed: 1, notSent: 1 }, sentAt: 'x', sentBy: 'office-1' };
    const teacher = await as(build({ existing }), 'Teacher', [sid(2)]).svc.get(SCHOOL, 'm', ctx);
    expect(teacher.recipients.map((r) => r.studentId)).toEqual([sid(2)]);
    expect(teacher.counts).toEqual({ delivered: 0, suppressed: 0, notSent: 1 });
    for (const role of ['Principal', 'VicePrincipal', 'Staff']) {
      expect((await as(build({ existing }), role).svc.get(SCHOOL, 'm', ctx)).recipients).toHaveLength(2);
      expect(await code(as(build(), role).svc.template(SCHOOL, ctx))).toBe('ok');
    }
    expect(await code(as(build({ existing }), 'Accountant').svc.get(SCHOOL, 'm', ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
    expect(await code(as(build(), 'Teacher', [sid(2)]).svc.template(SCHOOL, ctx))).toBe('ABSENCE_NOTE_NOT_ALLOWED');
  });
});
