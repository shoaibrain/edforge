/**
 * #1625 — Ed-Fi Contact dual-write, one-edit-reaches-every-sibling, and the
 * contacts reads. The transactions are asserted as built; DynamoDB is mocked.
 */
import { ContactsService } from './contacts.service';
import { sharedContactsEnabled } from '@app/common-utils';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const C1 = 'c1c1c1c1-0000-4000-8000-000000000001';
const ctx = { tenantId: T, userId: 'u-1', jwtToken: 'j', role: 'User' } as any;

const guardian = (guardianId: string, over: Record<string, unknown> = {}) => ({
  guardianId, relationship: 'mother', firstName: 'Sita', lastName: 'Rai', phone: '9801234567',
  isPrimary: true, hasPortalAccess: false, canPickup: true, ...over,
});
const student = (studentId: string, guardians: unknown[], over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `STUDENT#${studentId}`, studentId, primarySchoolId: SCHOOL, firstName: 'K', lastName: 'Rai',
  currentGradeLevel: '3', status: 'active', version: 4, guardians, ...over,
});
const contact = (over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `CONTACT#${C1}`, entityType: 'CONTACT', contactId: C1, contactUniqueId: C1,
  firstName: 'Sita', lastName: 'Rai', phone: '9801234567', isActive: true, version: 2, ...over,
});
const association = (studentId: string, schoolId = SCHOOL) => ({ entityType: 'STUDENT_CONTACT', studentId, contactId: C1, schoolId, isActive: true });

interface World {
  items?: Record<string, any>;
  gsi2?: Record<string, any[]>;
  members?: any[];
  roster?: any[];
  role?: string;
  scopeType?: string;
}

function build(w: World = {}) {
  const items = w.items ?? {};
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => items[key]),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => items[k.entityKey]).filter(Boolean)),
    queryGSI: jest.fn(async (_c: unknown, _i: string, pk: string) => ({ items: w.gsi2?.[pk] ?? [] })),
    query: jest.fn(async () => ({ items: w.members ?? [] })),
  };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: w.scopeType ?? 'school', role: w.role ?? 'Principal' }) };
  const directory: any = { roster: jest.fn().mockResolvedValue(w.roster ?? []) };
  return { svc: new ContactsService(ddb, scope, audit, directory), audit, ddb };
}

const keysOf = (items: any[]) => items.map((i) => i.Put?.Item?.entityKey ?? i.Update?.Key?.entityKey ?? i.Delete?.Key?.entityKey);
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

describe('sharedContactsEnabled (#1625)', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });

  it('is on unless switched off by env or flag', async () => {
    delete process.env.ACAD_SHARED_CONTACTS_ENABLED;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: {} });
    expect(await sharedContactsEnabled(T)).toBe(true);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSharedContacts: 'off' } });
    expect(await sharedContactsEnabled(T)).toBe(false);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: {} });
    process.env.ACAD_SHARED_CONTACTS_ENABLED = 'false';
    expect(await sharedContactsEnabled(T)).toBe(false);
  });
});

describe('ContactsService.planGuardianWrites (#1625 dual-write)', () => {
  it('a new guardian gets a contact, its lookups and an association, and the row is stamped', async () => {
    const { svc } = build();
    const plan = await svc.planGuardianWrites({} as any, ctx, { studentId: 's1', primarySchoolId: SCHOOL }, [], [guardian('g1', { email: 'Sita@X.com' }) as any]);
    const id = plan.guardians[0].contactId!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(keysOf(plan.items)).toEqual([`CONTACT#${id}`, `CONTACT_PHONE#9801234567#${id}`, `CONTACT_EMAIL#sita@x.com#${id}`, `STUDENT_CONTACT#s1#${id}`]);
    expect(plan.items[0].Put!.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(plan.items[3].Put!.Item).toMatchObject({ gsi2pk: `CONTACT#${id}`, gsi2sk: 'STUDENT#s1', relationship: 'mother', isPrimary: true });
  });

  it('a guardian naming an existing contact joins it and takes its person fields', async () => {
    const { svc } = build({ items: { [`CONTACT#${C1}`]: contact({ phone: '9811111111' }) } });
    const plan = await svc.planGuardianWrites({} as any, ctx, { studentId: 's2', primarySchoolId: SCHOOL }, [], [guardian('g2', { contactId: C1, phone: undefined }) as any]);
    expect(plan.guardians[0]).toMatchObject({ contactId: C1, phone: '9811111111' });
    expect(keysOf(plan.items)).toEqual([`STUDENT_CONTACT#s2#${C1}`]);
  });

  it('an unknown contactId is CONTACT_NOT_FOUND', async () => {
    const { svc } = build();
    expect(await code(svc.planGuardianWrites({} as any, ctx, { studentId: 's1', primarySchoolId: SCHOOL }, [], [guardian('g1', { contactId: C1 }) as any]))).toBe('CONTACT_NOT_FOUND');
  });

  it('a phone edit on one child reaches the contact, every sibling row and the payer family, but not the edited row', async () => {
    const s1 = student('s1', [guardian('g1', { contactId: C1 })]);
    const s2 = student('s2', [guardian('x'), guardian('g2', { contactId: C1 })]);
    const { svc } = build({
      items: {
        [`CONTACT#${C1}`]: contact(), 'STUDENT#s1': s1, 'STUDENT#s2': s2,
        'FAMILY#f1': { entityKey: 'FAMILY#f1', familyId: 'f1', isActive: true, payerContactId: C1, version: 7 },
      },
      gsi2: { [`CONTACT#${C1}`]: [association('s1'), association('s2')], s1: [{ familyId: 'f1' }], s2: [{ familyId: 'f1' }] },
    });
    const plan = await svc.planGuardianWrites({} as any, ctx, s1 as any, s1.guardians as any, [guardian('g1', { contactId: C1, phone: '9822222222' }) as any]);
    expect(keysOf(plan.items)).toEqual([
      `CONTACT#${C1}`,
      `CONTACT_PHONE#9801234567#${C1}`,
      `CONTACT_PHONE#9822222222#${C1}`,
      'STUDENT#s2',
      'FAMILY#f1',
    ]);
    expect(plan.items[0].Update!.ConditionExpression).toBe('#version = :v');
    expect(plan.items[3].Update!.UpdateExpression).toContain('guardians[1].#f_phone = :f_phone');
    expect(plan.items[3].Update!.ConditionExpression).toContain('guardians[1].guardianId = :gid');
    expect(plan.items[4].Update!.ConditionExpression).toBe('version = :v AND payerContactId = :payer');
    expect(plan.items[4].Update!.ExpressionAttributeValues![':f_primaryContact']).toEqual({ name: 'Sita Rai', phone: '9822222222' });
    expect(plan.fields).toEqual(['phone']);
  });

  it('a child-only change rewrites the association alone; a removed guardian ends it', async () => {
    const s1 = student('s1', [guardian('g1', { contactId: C1 }), guardian('g9', { contactId: 'other' })]);
    const { svc } = build();
    const plan = await svc.planGuardianWrites({} as any, ctx, s1 as any, s1.guardians as any, [guardian('g1', { contactId: C1, canPickup: false }) as any]);
    expect(keysOf(plan.items)).toEqual([`STUDENT_CONTACT#s1#${C1}`, 'STUDENT_CONTACT#s1#other']);
    expect(plan.items[0].Put!.Item).toMatchObject({ canPickup: false });
    expect(plan.items[1].Update!.UpdateExpression).toContain('isActive = :false');
  });
});

describe('ContactsService.update (#1625)', () => {
  it('one edit writes contact, lookups, every child row and the payer family in a single audited commit, field names only', async () => {
    const s1 = student('s1', [guardian('g1', { contactId: C1 })]);
    const s2 = student('s2', [guardian('g2', { contactId: C1 })], { primarySchoolId: 'school-2' });
    const { svc, audit } = build({
      items: {
        [`CONTACT#${C1}`]: contact(), 'STUDENT#s1': s1, 'STUDENT#s2': s2,
        'FAMILY#f1': { entityKey: 'FAMILY#f1', familyId: 'f1', isActive: true, payerContactId: C1, version: 1 },
      },
      gsi2: { [`CONTACT#${C1}`]: [association('s1'), association('s2', 'school-2')], s1: [{ familyId: 'f1' }] },
    });
    const out = await svc.update(SCHOOL, C1, { phone: '9833333333' }, ctx);
    expect(out.updated).toBe(2);
    expect(audit.commit).toHaveBeenCalledTimes(1);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(keysOf(items)).toEqual([`CONTACT#${C1}`, `CONTACT_PHONE#9801234567#${C1}`, `CONTACT_PHONE#9833333333#${C1}`, 'STUDENT#s1', 'STUDENT#s2', 'FAMILY#f1']);
    expect(events).toEqual([expect.objectContaining({ action: 'CONTACT_UPDATED', target: { type: 'Contact', id: C1 }, after: expect.objectContaining({ fields: ['phone'] }) })]);
    expect(JSON.stringify(events)).not.toContain('9833333333');
  });

  it('a cancelled transaction is STUDENT_CHANGED; a contact with no child at the school is CONTACT_NOT_FOUND', async () => {
    const s1 = student('s1', [guardian('g1', { contactId: C1 })]);
    const world = { items: { [`CONTACT#${C1}`]: contact(), 'STUDENT#s1': s1 }, gsi2: { [`CONTACT#${C1}`]: [association('s1')] } };
    const { svc, audit } = build(world);
    audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(svc.update(SCHOOL, C1, { phone: '1' }, ctx))).toBe('STUDENT_CHANGED');
    expect(await code(build(world).svc.update('school-9', C1, { phone: '1' }, ctx))).toBe('CONTACT_NOT_FOUND');
  });
});

describe('ContactsService reads (#1625)', () => {
  it('list groups one person across siblings, masks contact for a non-office role, and names families', async () => {
    const roster = [
      student('s1', [guardian('g1', { contactId: C1 })], { firstName: 'Asha' }),
      student('s2', [guardian('g2', { contactId: C1 }), guardian('g3', { firstName: 'Hari', phone: undefined, relationship: 'father' })], { firstName: 'Bina' }),
    ];
    const { svc } = build({ roster, role: 'Teacher', items: { [`CONTACT#${C1}`]: contact() }, members: [{ studentId: 's1', familyId: 'f1' }] });
    const page = await svc.list(SCHOOL, {} as any, ctx);
    expect(page.total).toBe(2);
    const sita = page.items.find((c) => c.firstName === 'Sita')!;
    expect(sita).toMatchObject({ source: 'contact', contactId: C1, contactMasked: true, familyIds: ['f1'] });
    expect(sita.phones[0].telephoneNumber).toBe('*******567');
    expect(sita.studentAssociations.map((a) => a.studentId)).toEqual(['s1', 's2']);
    expect(page.items.find((c) => c.firstName === 'Hari')).toMatchObject({ source: 'projection' });
    expect(JSON.stringify(page)).not.toContain('isActive');
  });

  it('missingPhone and candidateMatches filter; candidates are never shown to a masked role', async () => {
    const C2 = 'c2c2c2c2-0000-4000-8000-000000000002';
    const roster = [
      student('s1', [guardian('g1', { contactId: C1 })]),
      student('s2', [guardian('g2', { firstName: 'Gita', contactId: C2 })]),
      student('s3', [guardian('g3', { firstName: 'Hari', phone: undefined })]),
    ];
    const items = { [`CONTACT#${C1}`]: contact(), [`CONTACT#${C2}`]: contact({ entityKey: `CONTACT#${C2}`, contactId: C2, contactUniqueId: C2, firstName: 'Gita' }) };
    const office = build({ roster, items });
    expect((await office.svc.list(SCHOOL, { missingPhone: true } as any, ctx)).items.map((c) => c.firstName)).toEqual(['Hari']);
    const cand = await office.svc.list(SCHOOL, { mode: 'candidateMatches' } as any, ctx);
    expect(cand.candidateMatches).toEqual([{ reason: 'phone', keys: expect.any(Array) }]);
    expect(cand.items.map((c) => c.firstName).sort()).toEqual(['Gita', 'Sita']);
    const masked = await build({ roster, items, role: 'Teacher' }).svc.list(SCHOOL, { mode: 'candidateMatches' } as any, ctx);
    expect(masked).toMatchObject({ candidateMatches: [], items: [] });
  });

  it('get returns a contact with a child at the school, else 404; a section scope is refused', async () => {
    const s1 = student('s1', [guardian('g1', { contactId: C1 })]);
    const world = { items: { [`CONTACT#${C1}`]: contact(), 'STUDENT#s1': s1 }, gsi2: { [`CONTACT#${C1}`]: [association('s1')] } };
    await expect(build(world).svc.get(SCHOOL, C1, ctx)).resolves.toMatchObject({ contactId: C1, contactMasked: false, phones: [{ telephoneNumber: '9801234567' }] });
    expect(await code(build(world).svc.get('school-9', C1, ctx))).toBe('CONTACT_NOT_FOUND');
    expect(await code(build({ ...world, scopeType: 'section' }).svc.get(SCHOOL, C1, ctx))).toBe('SHARED_CONTACT_SCHOOL_ONLY');
  });

  it('a 6.B02 contact not yet back-filled is read from its guardian rows', async () => {
    const roster = [student('s1', [guardian('g1', { contactUniqueId: 'legacy-1' })]), student('s2', [guardian('g2', { contactUniqueId: 'legacy-1' })])];
    const out = await build({ roster }).svc.get(SCHOOL, 'legacy-1', ctx);
    expect(out).toMatchObject({ source: 'projection', contactUniqueId: 'legacy-1' });
    expect(out.studentAssociations).toHaveLength(2);
  });

  it('family guardians dedupe a person across children and mark the payer first', async () => {
    const { svc } = build({
      items: {
        'STUDENT#s1': student('s1', [guardian('g1', { contactId: C1 }), guardian('g4', { firstName: 'Hari', relationship: 'father', phone: '9800000004' })]),
        'STUDENT#s2': student('s2', [guardian('g2', { contactId: C1 })]),
      },
    });
    const out = await svc.familyGuardians({} as any, ctx, SCHOOL, C1, ['s1', 's2']);
    expect(out[0]).toMatchObject({ contactId: C1, isPayer: true, studentIds: ['s1', 's2'], relationships: ['mother'] });
    expect(out[1]).toMatchObject({ firstName: 'Hari', isPayer: false });
  });
});
