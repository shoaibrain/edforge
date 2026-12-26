/** "No contact" set on one child's guardian entry holds on every read that lists the same person under a sibling. */
import { guardianContacts } from '../attendance/guardian-contact';
import { FamiliesService } from '../families/families.service';
import { ContactsService, toContactDto } from './contacts/contacts.service';
import { GuardianDirectoryService, primaryGuardianPhone } from './guardian-directory';
import { contactBlockOf } from '@app/common-utils';
import { UpdateStudentDtoZ } from '../common/dto/zod-dtos';
import { StudentsService } from './students.service';

const T = 't';
const SCHOOL = 'school-1';
const ctx = { tenantId: T, userId: 'u', jwtToken: 'j', role: 'User' } as any;
const mother = { guardianId: 'g1', firstName: 'Sita', lastName: 'Rai', relationship: 'mother', phone: '9801234567', email: 'sita@example.test', isPrimary: true };
const marked = { studentId: 'marked', firstName: 'Asha', lastName: 'Rai', status: 'active', guardians: [{ ...mother, guardianId: 'g0', contactRestricted: true }] };
const sibling = { studentId: 'sib', firstName: 'Mira', lastName: 'Rai', status: 'active', guardians: [mother] };

const store = (extra: Record<string, unknown> = {}) => ({
  getClient: async () => ({}),
  getSystemClient: () => ({}),
  query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: prefix === 'STUDENT#' ? [marked, sibling] : [] })),
  queryGSI: async () => ({ items: [sibling] }),
  batchGetItems: async (_c: unknown, keys: Array<{ entityKey: string }>) => (keys.some((k) => k.entityKey === 'STUDENT#sib') ? [sibling] : []),
  ...extra,
}) as any;
const scope = { resolveScope: async () => ({ type: 'section', role: 'Principal', studentIds: ['sib'] }) } as any;
const block = contactBlockOf(marked.guardians);

describe('a guardian marked no contact on a sibling', () => {
  it('is marked in the guardian directory, to a reader who sees only the other child', async () => {
    const page = await new GuardianDirectoryService(store(), scope).list(SCHOOL, {} as any, ctx);
    expect(page.items).toEqual([expect.objectContaining({ contactRestricted: true })]);
  });

  it('is not the number to call after an absence, or on the student list', async () => {
    expect((await guardianContacts(store(), {} as any, T, ['sib'])).get('sib')).toBeNull();
    expect(primaryGuardianPhone(sibling as any, true, block)).toEqual({});
  });

  it('is marked on the contact, and listed by name alone on a family', async () => {
    const rows = [{ student: sibling, guardian: mother, index: 0 }] as any;
    expect(toContactDto('k', undefined, rows, [], true, block).studentAssociations[0].contactRestricted).toBe(true);
    const contacts = new ContactsService(store(), scope, {} as any, {} as any);
    const [person] = await contacts.familyGuardians({} as any, ctx, SCHOOL, undefined, ['sib']);
    expect(person).toMatchObject({ firstName: 'Sita' });
    expect(person).not.toHaveProperty('phone');
    expect(person).not.toHaveProperty('email');
  });

  it('leaves the family payer by name alone, and saving that name back keeps the stored number', async () => {
    const family = { familyId: 'f1', schoolId: SCHOOL, name: 'Rai', primaryContact: { name: 'Sita Rai', phone: mother.phone }, isActive: true, version: 1 };
    const audit = { commit: jest.fn(async () => 'committed') };
    const ddb = store({ getTableName: () => 'tbl', getItem: async () => family, queryGSIFilled: async () => ({ items: [family], hasMore: false }) });
    const families = new FamiliesService(ddb, {} as any, audit as any);
    expect((await families.listFamilies(SCHOOL, {}, ctx)).items[0].primaryContact).toEqual({ name: 'Sita Rai' });
    await families.updateFamily('f1', SCHOOL, { primaryContact: { name: 'Sita Rai' }, notes: 'n' } as any, ctx);
    expect(JSON.stringify(audit.commit.mock.calls[0])).toContain(mother.phone);
  });
});

describe('the sibling\'s own record', () => {
  const view = () => ({ guardians: [{ guardianId: 'g1' }] });
  const mark = (portal: boolean, student: unknown = sibling) =>
    (new (StudentsService as any)(store(), {}, {}, {}, {}, {}, {}, {}, {}) as any).withMarkElsewhere(view(), student, ctx, portal);

  it('tells staff the guardian is marked on another child, and tells a family reader nothing', async () => {
    expect((await mark(false)).guardians).toEqual([{ guardianId: 'g1', contactRestrictedElsewhere: true }]);
    expect(await mark(true)).toEqual(view());
    expect(await mark(false, marked)).toEqual(view());
  });

  it('drops the field when the record is saved back', () => {
    const sent = { guardians: [{ ...mother, guardianId: '7f9a1c1e-0000-4000-8000-000000000001', hasPortalAccess: false, canPickup: true, contactRestrictedElsewhere: true }] };
    const saved = UpdateStudentDtoZ.schema.parse(sent) as any;
    expect(saved.guardians[0]).not.toHaveProperty('contactRestrictedElsewhere');
    expect(saved.guardians[0]).not.toHaveProperty('contactRestricted');
  });
});
