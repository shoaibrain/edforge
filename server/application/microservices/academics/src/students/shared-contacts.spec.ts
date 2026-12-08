/**
 * ACAD-6.B02 (#1261.2) — shared guardians: schemas, refusals and the role
 * tables. The transactions are proven over DynamoDB Local
 * (shared-contacts.integration.spec.ts).
 */
import { linkSharedContactSchema, updateSharedContactSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { unknownFields } from '../common/dto/strict-body';
import { SharedContactsController } from './shared-contacts.controller';
import { SharedContactsService } from './shared-contacts';
import { ContactsService } from './contacts/contacts.service';
import { guardianKey } from './guardian-directory';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'aaaaaaaa-0000-4000-8000-000000000002';
const GA = 'cccccccc-0000-4000-8000-000000000001';
const GB = 'cccccccc-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
const guardian = (guardianId: string, over: Record<string, unknown> = {}) => ({ guardianId, relationship: 'mother', firstName: 'Sita', lastName: 'Rai', isPrimary: true, hasPortalAccess: false, canPickup: true, ...over });
const student = (studentId: string, guardians: unknown[], over: Record<string, unknown> = {}) => ({ studentId, primarySchoolId: SCHOOL, firstName: 'K', lastName: 'Rai', status: 'active', version: 1, guardians, ...over });
const members = [{ studentId: A, guardianId: GA }, { studentId: B, guardianId: GB }];

describe('shared contact schemas', () => {
  it('a link takes 2 to 20 member rows and nothing else', () => {
    expect(linkSharedContactSchema.safeParse({ members }).success).toBe(true);
    expect(linkSharedContactSchema.safeParse({ members: members.slice(0, 1) }).success).toBe(false);
    expect(unknownFields(linkSharedContactSchema, { members, phone: '1' })).toEqual(['phone']);
  });

  it('an edit names the person\'s own fields; null clears an optional one; per-child fields are refused', () => {
    expect(updateSharedContactSchema.safeParse({ phone: '9801234567', alternatePhone: null }).success).toBe(true);
    expect(updateSharedContactSchema.safeParse({ firstName: null }).success).toBe(false);
    expect(updateSharedContactSchema.safeParse({}).success).toBe(false);
    expect(unknownFields(updateSharedContactSchema, { phone: '1', isPrimary: true, relationship: 'father' }).sort()).toEqual(['isPrimary', 'relationship']);
  });
});

describe('guardianKey', () => {
  it('a linked contact is one person even with different phones; unlinked rows keep the email/phone rule', () => {
    const a = guardianKey('t', { guardianId: GA, phone: '9800000001', contactUniqueId: 'c1' }, A);
    const b = guardianKey('t', { guardianId: GB, phone: '9800000002', contactUniqueId: 'c1' }, B);
    expect(a).toBe(b);
    expect(guardianKey('t', { guardianId: GA, phone: '9800000001' }, A)).not.toBe(guardianKey('t', { guardianId: GB, phone: '9800000002' }, B));
  });
});

describe('SharedContactsService refusals', () => {
  const env = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (env === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = env; });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSharedContacts: 'on' } }); };
  function build(students: any[], scope: any = { type: 'school' }) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue(students),
      getTableName: () => 'tbl',
      getItem: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({ items: [] }),
      queryGSI: jest.fn().mockResolvedValue({ items: [] }),
    };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const directory: any = { roster: jest.fn().mockResolvedValue(students) };
    const contacts = new ContactsService(ddb, { resolveScope: jest.fn().mockResolvedValue(scope) } as any, audit, directory);
    const svc = new SharedContactsService(ddb, contacts);
    return { svc, audit };
  }
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

  it('off is SHARED_CONTACTS_DISABLED; a section scope is SHARED_CONTACT_SCHOOL_ONLY', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSharedContacts: 'off' } });
    expect(await code(build([]).svc.link(SCHOOL, { members }, ctx))).toBe('SHARED_CONTACTS_DISABLED');
    on();
    expect(await code(build([], { type: 'section' }).svc.link(SCHOOL, { members }, ctx))).toBe('SHARED_CONTACT_SCHOOL_ONLY');
  });

  it('a repeated student, another school\'s student, a missing guardian row and two different contacts are refused', async () => {
    on();
    expect(await code(build([]).svc.link(SCHOOL, { members: [members[0], { studentId: A, guardianId: GB }] }, ctx))).toBe('CONTACT_MEMBER_REPEATED');
    expect(await code(build([student(A, [guardian(GA)]), student(B, [guardian(GB)], { primarySchoolId: 'other' })]).svc.link(SCHOOL, { members }, ctx))).toBe('STUDENT_NOT_FOUND');
    expect(await code(build([student(A, [guardian(GA)]), student(B, [])]).svc.link(SCHOOL, { members }, ctx))).toBe('GUARDIAN_NOT_FOUND');
    expect(await code(build([student(A, [guardian(GA, { contactUniqueId: 'c1' })]), student(B, [guardian(GB, { contactUniqueId: 'c2' })])]).svc.link(SCHOOL, { members }, ctx))).toBe('CONTACT_MEMBERS_SPLIT');
  });

  it('a student\'s second row in the same contact is refused', async () => {
    on();
    const s = [student(A, [guardian(GA, { contactUniqueId: 'c1' })]), student(B, [guardian('dddddddd-0000-4000-8000-000000000001', { contactUniqueId: 'c1' }), guardian(GB)])];
    expect(await code(build(s).svc.link(SCHOOL, { members }, ctx))).toBe('CONTACT_MEMBER_REPEATED');
  });

  it('an edit of an unknown contact is CONTACT_NOT_FOUND; an email change of a guardian with an account is refused', async () => {
    on();
    expect(await code(build([student(A, [guardian(GA)])]).svc.update(SCHOOL, 'c1', { phone: '1' }, ctx))).toBe('CONTACT_NOT_FOUND');
    const linked = [student(A, [guardian(GA, { contactUniqueId: 'c1', userId: 'parent-1' })]), student(B, [guardian(GB, { contactUniqueId: 'c1' })])];
    const { svc, audit } = build(linked);
    expect(await code(svc.update(SCHOOL, 'c1', { email: 'new@example.com' }, ctx))).toBe('CONTACT_EMAIL_ACCOUNT_OWNED');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('an edit writes each row at its position, bound to the version and guardian id, and audits field names only', async () => {
    on();
    const linked = [student(A, [guardian('dddddddd-0000-4000-8000-000000000001'), guardian(GA, { contactUniqueId: 'c1' })]), student(B, [guardian(GB, { contactUniqueId: 'c1' })])];
    const { svc, audit } = build(linked);
    await svc.update(SCHOOL, 'c1', { phone: '9811111111', employer: null }, ctx);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Update.UpdateExpression).toContain('guardians[1].#f_phone = :f_phone');
    expect(items[0].Update.UpdateExpression).toContain('REMOVE guardians[1].#f_employer');
    expect(items[0].Update.ConditionExpression).toContain('guardians[1].guardianId = :gid');
    expect(items[1].Update.UpdateExpression).toContain('guardians[0].#f_phone');
    expect(events[0]).toMatchObject({ action: 'CONTACT_UPDATED', target: { type: 'Contact', id: 'c1' }, after: { fields: ['employer', 'phone'] } });
    expect(JSON.stringify(events)).not.toContain('9811111111');
  });
});

describe('contacts routes role table', () => {
  it('link and edit require students:edit (TenantAdmin, Principal, VicePrincipal)', async () => {
    const h = () => createAccessHarness({ service: 'academics' });
    const link = await roleTable(h(), { controller: SharedContactsController, handler: SharedContactsController.prototype.link, params: { schoolId: SCHOOL }, body: { members } }, async () => undefined);
    const edit = await roleTable(h(), { controller: SharedContactsController, handler: SharedContactsController.prototype.update, params: { schoolId: SCHOOL, contactUniqueId: 'c1' }, body: { phone: '1' } }, async () => undefined);
    const allowed = (out: Record<string, unknown>) => PERSONAS.filter((p) => out[p] === 'allow').sort();
    expect(allowed(link)).toEqual(allowed(edit));
    expect(allowed(link)).toEqual(['Principal', 'TenantAdmin', 'VicePrincipal']);
  });
});
