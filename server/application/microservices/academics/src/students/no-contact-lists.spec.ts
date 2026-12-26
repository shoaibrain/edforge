/** A marked person's contact details on staff lists, and on a family's read of a child. */
import { contactBlockOf } from '@app/common-utils';
import { FamilySearchService } from '../families/family-search';
import { ContactsService, toContactDto } from './contacts/contacts.service';
import { gatherGuardians, GuardianDirectoryService, keepsNoContactDetails, toDirectoryItem } from './guardian-directory';
import { StudentsService } from './students.service';

const mother = { guardianId: 'm', firstName: 'Sita', lastName: 'Rai', relationship: 'mother', phone: '9801234567', email: 'sita@example.test', address: { city: 'x' }, userId: 'mother-user' };
const sibling = { studentId: 'b', firstName: 'Mira', lastName: 'Rai', guardians: [{ ...mother, guardianId: 'm2', contactRestricted: true }] };
const child = { studentId: 's', firstName: 'Asha', lastName: 'Rai', guardians: [mother], emergencyContacts: [{ name: 'Sita Rai', relationship: 'mother', phone: mother.phone, priority: 1 }] };
const block = contactBlockOf(sibling.guardians);

describe('who keeps a marked person\'s details', () => {
  it.each(['TenantAdmin', 'Principal', 'VicePrincipal'])('%s does', (role) => expect(keepsNoContactDetails(role, 'User')).toBe(true));
  it.each(['Teacher', 'Staff', 'Accountant', 'Counselor', 'Nurse', undefined])('%s does not', (role) => expect(keepsNoContactDetails(role, 'User')).toBe(false));
});

describe('the guardian directory and family lists', () => {
  const [entry] = gatherGuardians('t', [child as any], block.person);

  it.each([true, false])('send name and mark alone (full contact: %s)', (full) => {
    const item = toDirectoryItem(entry, full);
    expect(item).toMatchObject({ firstName: 'Sita', contactRestricted: true });
    expect(item).not.toHaveProperty('phone');
    expect(item).not.toHaveProperty('email');
  });

  it('are complete for a record keeper', () => {
    expect(toDirectoryItem(entry, true, true)).toMatchObject({ phone: mother.phone, email: mother.email });
  });
});

describe('the shared contacts reads', () => {
  const rows = [{ student: child, guardian: mother, index: 0 }] as any;

  it('send name and mark alone', () => {
    const dto = toContactDto('k', undefined, rows, [], true, block);
    expect(dto.phones).toEqual([]);
    expect(dto.emails).toEqual([]);
    expect(dto).not.toHaveProperty('address');
    expect(dto).not.toHaveProperty('loginUserId');
    expect(dto.studentAssociations[0].contactRestricted).toBe(true);
  });

  it('are complete for a record keeper', () => {
    const dto = toContactDto('k', undefined, rows, [], true, block, true);
    expect(dto.phones[0].telephoneNumber).toBe(mother.phone);
    expect(dto.emails[0].electronicMailAddress).toBe(mother.email);
  });
});

describe('a family\'s read of one child', () => {
  const ddb = { getSystemClient: () => ({}), query: async () => ({ items: [child, sibling] }) };
  const read = (userId: string) => (new (StudentsService as any)(ddb, {}, {}, {}, {}, {}, {}, {}, {}) as any)
    .withMarkElsewhere(JSON.parse(JSON.stringify(child)), child, { tenantId: 't', userId, role: 'User' }, true);

  it('leaves a person marked on a sibling by name alone, and says nothing about the mark', async () => {
    const out = await read('father-user');
    expect(out.guardians[0]).toEqual({ guardianId: 'm', firstName: 'Sita', lastName: 'Rai', relationship: 'mother', userId: 'mother-user' });
    expect(out.emergencyContacts).toEqual([]);
  });

  it('is complete for that person', async () => {
    expect((await read('mother-user')).guardians[0].phone).toBe(mother.phone);
  });
});

describe('each staff list, read by an office role', () => {
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
  const marked = { ...child, status: 'active', primarySchoolId: 'school-1', guardians: [{ ...mother, contactUniqueId: 'cu1', contactRestricted: true }] };
  const scope = { resolveScope: async () => ({ type: 'school', role: 'Staff' }) } as any;
  const ddb = {
    getClient: async () => ({}),
    getSystemClient: () => ({}),
    query: async (_c: unknown, _t: string, prefix: string) => ({ items: prefix === 'STUDENT#' ? [marked] : [] }),
    queryGSI: async () => ({ items: [] }),
    batchGetItems: async () => [],
    getItem: async () => undefined,
  } as any;
  const directory = new GuardianDirectoryService(ddb, scope);
  jest.spyOn(directory, 'roster').mockResolvedValue([marked] as any);
  const families = new FamilySearchService(ddb, scope, directory);
  Object.assign(families, {
    families: async () => [{ familyId: 'f1', name: 'Rai' }],
    members: async () => [{ familyId: 'f1', studentId: 's' }],
  });
  const contacts = new ContactsService(ddb, scope, {} as any, directory);
  Object.assign(contacts, { enabled: async () => true });

  const nothingSent = (body: unknown) => {
    const sent = JSON.stringify(body);
    expect(sent).toContain('Sita');
    expect(sent).not.toContain(mother.phone);
    expect(sent).not.toContain(mother.email);
  };

  it('the guardian directory', async () => {
    nothingSent(await directory.list('school-1', {} as any, ctx));
  });

  it('family search', async () => {
    nothingSent((await families.search('school-1', { q: 'Sita' } as any, ctx)).items[0].guardians);
  });

  it('families with members', async () => {
    nothingSent((await families.withMembers('school-1', [{ id: 'f1' } as any], ctx))[0].guardians);
  });

  it('the contacts list and one contact', async () => {
    const page = await contacts.list('school-1', {} as any, ctx);
    nothingSent(page);
    nothingSent(await contacts.get('school-1', 'cu1', ctx));
  });
});
