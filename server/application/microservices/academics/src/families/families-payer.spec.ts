/**
 * #1625 — the family's payer Contact: explicit on create/update, auto-linked
 * on addMember only when the child's guardian is the person already typed
 * (HQ ruling A+), kept on an echoed `primaryContact`, cleared only on an
 * explicit null or a different person. Every write is audited.
 */
import { autoPayerFor, FamiliesService } from './families.service';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const FAM = 'f0f0f0f0-0000-4000-8000-000000000001';
const C1 = 'c1c1c1c1-0000-4000-8000-000000000001';
const C2 = 'c2c2c2c2-0000-4000-8000-000000000002';
const ctx = { tenantId: T, userId: 'u-1', jwtToken: 'j', role: 'User' } as any;

const guardian = (over: Record<string, unknown> = {}) => ({
  guardianId: 'g1', relationship: 'mother', firstName: 'Sita', lastName: 'Rai', phone: '9801234567',
  isPrimary: true, hasPortalAccess: false, canPickup: true, contactId: C1, ...over,
}) as any;
const family = (over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `FAMILY#${FAM}`, entityType: 'FAMILY', familyId: FAM, schoolId: SCHOOL, name: 'Rai family',
  primaryContact: { name: 'Sita Rai' }, isActive: true, version: 3, gsi1pk: 'x', gsi1sk: 'x', ...over,
});
const payerContact = (over: Record<string, unknown> = {}) => ({ contactId: C1, firstName: 'Sita', lastName: 'Rai', phone: '9801234567', isActive: true, version: 1, ...over });

function build(rows: Record<string, any>, contacts: Record<string, any> = {}) {
  const ddb: any = {
    getSystemClient: () => ({}),
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    query: jest.fn().mockResolvedValue({ items: [] }),
    queryGSI2: jest.fn().mockResolvedValue({ items: [] }),
    batchGetItems: jest.fn().mockResolvedValue([]),
  };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const contactsSvc: any = {
    resolvePayer: jest.fn(async (_c: unknown, _t: string, _s: string, id: string) => {
      if (!contacts[id]) throw Object.assign(new Error('payer'), { response: { code: 'PAYER_CONTACT_NOT_FOUND' } });
      return contacts[id];
    }),
    loadContact: jest.fn(async (_c: unknown, _t: string, id: string) => contacts[id]),
    familyGuardians: jest.fn().mockResolvedValue([{ key: 'k', contactId: C1, isPayer: true }]),
  };
  return { svc: new FamiliesService(ddb, contactsSvc, audit), audit, ddb, contactsSvc };
}

const familyUpdate = (audit: any) => audit.commit.mock.calls[0][2].find((i: any) => i.Update?.Key?.entityKey === `FAMILY#${FAM}`)?.Update;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

describe('autoPayerFor (#1625, HQ A+)', () => {
  it('links the primary guardian first when it matches the typed contact by name, phone or email', () => {
    const other = guardian({ guardianId: 'g2', isPrimary: false, contactId: C2, firstName: 'Hari', phone: '9800000002' });
    expect(autoPayerFor({ primaryContact: { name: 'sita  rai' } }, [other, guardian()])?.contactId).toBe(C1);
    expect(autoPayerFor({ primaryContact: { name: 'Mrs R', phone: '980-000-0002' } }, [guardian(), other])?.contactId).toBe(C2);
    expect(autoPayerFor({ primaryContact: { name: 'X', email: 'SITA@x.com' } }, [guardian({ email: 'sita@x.com' })])?.contactId).toBe(C1);
  });

  it('never overrides: no match, no Contact, or a payer already set leaves the family as typed', () => {
    expect(autoPayerFor({ primaryContact: { name: 'Gita Devi', phone: '9811111111' } }, [guardian()])).toBeUndefined();
    expect(autoPayerFor({ primaryContact: { name: 'Sita Rai' } }, [guardian({ contactId: undefined })])).toBeUndefined();
    expect(autoPayerFor({ payerContactId: C2, primaryContact: { name: 'Sita Rai' } }, [guardian()])).toBeUndefined();
  });
});

describe('FamiliesService payer (#1625)', () => {
  it('create with payerContactId derives primaryContact from the Contact, audited with field names only', async () => {
    const { svc, audit } = build({}, { [C1]: payerContact() });
    const out = await svc.createFamily(SCHOOL, { name: 'Rai family', payerContactId: C1 } as any, ctx);
    expect(out).toMatchObject({ payerContactId: C1, primaryContact: { name: 'Sita Rai', phone: '9801234567' } });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.Item).toMatchObject({ payerContactId: C1, contactIds: [C1] });
    expect(events[0]).toMatchObject({ action: 'FAMILY_CREATED', after: { fields: ['name', 'payerContactId'], payerContactId: C1 } });
    expect(JSON.stringify(events)).not.toContain('9801234567');
    expect(JSON.stringify(out)).not.toContain('isActive');
  });

  it('create with neither contact is FAMILY_CONTACT_REQUIRED; an unknown payer is refused', async () => {
    expect(await code(build({}).svc.createFamily(SCHOOL, { name: 'X' } as any, ctx))).toBe('FAMILY_CONTACT_REQUIRED');
    expect(await code(build({}).svc.createFamily(SCHOOL, { name: 'X', payerContactId: C2 } as any, ctx))).toBe('PAYER_CONTACT_NOT_FOUND');
  });

  it('update with payerContactId links and re-syncs primaryContact', async () => {
    const f = family();
    const { svc, audit } = build({ [`FAMILY#${FAM}`]: f }, { [C1]: payerContact() });
    await svc.updateFamily(FAM, SCHOOL, { payerContactId: C1 } as any, ctx);
    const u = familyUpdate(audit);
    expect(u.UpdateExpression).toContain('payerContactId = :payerContactId');
    expect(u.ExpressionAttributeValues[':primaryContact']).toEqual({ name: 'Sita Rai', phone: '9801234567' });
    expect(u.ExpressionAttributeValues[':contactIds']).toEqual([C1]);
    expect(u.ConditionExpression).toBe('version = :currentVersion');
  });

  it('an echoed primaryContact keeps the payer; one naming a different person clears it; explicit null clears it', async () => {
    const linked = family({ payerContactId: C1, primaryContact: { name: 'Sita Rai', phone: '9801234567' } });
    const echo = build({ [`FAMILY#${FAM}`]: linked }, { [C1]: payerContact() });
    await echo.svc.updateFamily(FAM, SCHOOL, { primaryContact: { name: 'Sita Rai', phone: '9801234567' }, notes: 'n' } as any, ctx);
    expect(familyUpdate(echo.audit).UpdateExpression).not.toContain('REMOVE');

    const sameButEdited = build({ [`FAMILY#${FAM}`]: linked }, { [C1]: payerContact() });
    await sameButEdited.svc.updateFamily(FAM, SCHOOL, { primaryContact: { name: 'Sita Rai', phone: '9899999999' } } as any, ctx);
    expect(familyUpdate(sameButEdited.audit).UpdateExpression).not.toContain('REMOVE');

    const other = build({ [`FAMILY#${FAM}`]: linked }, { [C1]: payerContact() });
    await other.svc.updateFamily(FAM, SCHOOL, { primaryContact: { name: 'Gita Devi', phone: '9811111111' } } as any, ctx);
    expect(familyUpdate(other.audit).UpdateExpression).toContain('REMOVE payerContactId');

    const cleared = build({ [`FAMILY#${FAM}`]: linked }, { [C1]: payerContact() });
    await cleared.svc.updateFamily(FAM, SCHOOL, { payerContactId: null } as any, ctx);
    expect(familyUpdate(cleared.audit).UpdateExpression).toContain('REMOVE payerContactId');
    expect(cleared.audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'FAMILY_UPDATED', after: { payerContactId: null } });
  });

  it('addMember joins the child\'s Contacts and auto-links a matching payer in one audited transaction', async () => {
    const student = { studentId: 's1', primarySchoolId: SCHOOL, firstName: 'K', lastName: 'Rai', guardians: [guardian()] };
    const { svc, audit } = build({ [`FAMILY#${FAM}`]: family(), 'STUDENT#s1': student });
    await svc.addMember(FAM, SCHOOL, { studentId: 's1' } as any, ctx);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.Item.entityKey).toBe(`FAMILY_MEMBER#${FAM}#s1`);
    expect(items[1].Update).toMatchObject({ ConditionExpression: 'version = :v' });
    expect(items[1].Update.ExpressionAttributeValues).toMatchObject({ ':payer': C1, ':contactIds': [C1], ':primaryContact': { name: 'Sita Rai', phone: '9801234567' } });
    expect(events[0]).toMatchObject({ action: 'FAMILY_MEMBER_ADDED', after: { studentId: 's1', payerContactId: C1 } });
  });

  it('addMember leaves a differently typed payer untouched and maps a lost family race to 409', async () => {
    const student = { studentId: 's1', primarySchoolId: SCHOOL, firstName: 'K', lastName: 'Rai', guardians: [guardian()] };
    const typed = family({ primaryContact: { name: 'Gita Devi', phone: '9811111111' } });
    const { svc, audit } = build({ [`FAMILY#${FAM}`]: typed, 'STUDENT#s1': student });
    await svc.addMember(FAM, SCHOOL, { studentId: 's1' } as any, ctx);
    expect(audit.commit.mock.calls[0][2][1].Update.ExpressionAttributeValues[':payer']).toBeUndefined();

    const race = build({ [`FAMILY#${FAM}`]: family(), 'STUDENT#s1': student });
    race.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] }));
    expect(await code(race.svc.addMember(FAM, SCHOOL, { studentId: 's1' } as any, ctx))).toMatch(/modified concurrently/);
  });

  it('getFamily returns the family guardians with the payer', async () => {
    const { svc, contactsSvc } = build({ [`FAMILY#${FAM}`]: family({ payerContactId: C1 }) });
    const out = await svc.getFamily(FAM, SCHOOL, ctx);
    expect(out.guardians).toEqual([{ key: 'k', contactId: C1, isPayer: true }]);
    expect(contactsSvc.familyGuardians).toHaveBeenCalledWith({}, ctx, SCHOOL, C1, []);
  });
});
