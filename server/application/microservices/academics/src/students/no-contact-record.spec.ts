/** A "no contact" person's contact details go only to the roles that keep the student record. */
import { StudentsService } from './students.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
const home = { relationship: 'mother', firstName: 'Sita', lastName: 'Rai', phone: '9801234567', email: 'sita@example.test', isPrimary: true };
const father = { guardianId: 'f', relationship: 'father', firstName: 'Ram', lastName: 'Rai', phone: '9807654321', contactRestricted: true, address: { city: 'x' } };
const mother = { ...home, guardianId: 'm' };
const contacts = [
  { name: 'Ram Rai', relationship: 'father', phone: '9807654321', priority: 1 },
  { name: 'Uncle', relationship: 'uncle', phone: '9801111111', priority: 2 },
  { name: 'Aunt', relationship: 'aunt', phone: '9802222222', priority: 3 },
];
const student = { studentId: 's', guardians: [mother, father], emergencyContacts: contacts };
const sibling = { studentId: 'b', guardians: [{ ...mother, guardianId: 'm2', contactRestricted: true }] };
const marked = { studentId: 'c', guardians: [{ guardianId: 'x', firstName: 'Some', lastName: 'One', phone: '9802222222', contactRestricted: true }] };

const service = (rows: unknown[] | Error = [student], role = 'Teacher') => {
  const ddb = {
    getSystemClient: () => ({}),
    query: async () => { if (rows instanceof Error) throw rows; return { items: rows }; },
  };
  const scope = { resolveScope: async () => ({ type: 'section', role }) };
  const s = new (StudentsService as any)(ddb, {}, {}, {}, {}, {}, {}, {}, {}) as any;
  s.dataScopeService = scope;
  s.logger = { warn: jest.fn() };
  return s;
};
const view = () => JSON.parse(JSON.stringify(student));
const read = (role: string | undefined, rows?: unknown[] | Error, context = ctx) =>
  service(rows).withMarkElsewhere(view(), student, context, false, role);

describe('a marked person on a staff read of one student', () => {
  it.each(['Teacher', 'Staff', 'Accountant', 'Counselor', 'Nurse'])('is left with name and mark for %s', async (role) => {
    const out = await read(role);
    expect(out.guardians[1]).toEqual({ guardianId: 'f', relationship: 'father', firstName: 'Ram', lastName: 'Rai', contactRestricted: true });
    expect(out.guardians[0]).toEqual(mother);
    expect(out.emergencyContacts.map((c: any) => c.name)).toEqual(['Uncle', 'Aunt']);
  });

  it.each(['Principal', 'VicePrincipal'])('is complete for %s', async (role) => {
    expect(await read(role)).toEqual(view());
  });

  it('is complete for the tenant admin', async () => {
    expect(await read(undefined, undefined, { ...ctx, role: 'TenantAdmin' })).toEqual(view());
  });

  it('includes a person marked on another child, and a number marked for anyone', async () => {
    const out = await read('Teacher', [student, sibling, marked]);
    expect(out.guardians[0]).toEqual({ guardianId: 'm', relationship: 'mother', firstName: 'Sita', lastName: 'Rai', isPrimary: true, contactRestrictedElsewhere: true });
    expect(out.emergencyContacts.map((c: any) => c.name)).toEqual(['Uncle']);
  });

  it('keeps the record\'s own marks when the other records cannot be read', async () => {
    const out = await read('Teacher', new Error('unread'));
    expect(out.guardians[1]).not.toHaveProperty('phone');
  });
});

describe('a save by a writer who was not given those details', () => {
  const sent = () => ({
    guardians: [{ ...mother }, { guardianId: 'f', relationship: 'father', firstName: 'Ram', lastName: 'Rai' }],
    emergencyContacts: [contacts[1], contacts[2]],
  });
  const save = async (role: string) => {
    const updates = sent() as any;
    await service([student], role).keepUnseenContacts(updates, { ...student, primarySchoolId: 'school' }, ctx);
    return updates;
  };

  it('keeps the stored ones', async () => {
    const updates = await save('Staff');
    expect(updates.guardians[1]).toMatchObject({ phone: father.phone, address: father.address });
    expect(updates.emergencyContacts.map((c: any) => c.name)).toEqual(['Uncle', 'Aunt', 'Ram Rai']);
  });

  it('leaves a record keeper\'s removal as sent', async () => {
    expect(await save('Principal')).toEqual(sent());
  });
});

describe('updateStudent by a writer who was not given those details', () => {
  const stored = { ...student, tenantId: 't', firstName: 'A', lastName: 'Rai', primarySchoolId: 'school', currentGradeLevel: '1', status: 'active', version: 1 };
  const write = async (role: string | Error) => {
    const updateItem = jest.fn(async (..._args: any[]) => ({ ...stored }));
    const ddb = {
      getClient: async () => ({ send: jest.fn() }),
      getSystemClient: () => ({}),
      getItem: async () => stored,
      query: async () => ({ items: [], hasMore: false }),
      queryGSI: async () => ({ items: [], hasMore: false }),
      updateItem,
      getTableName: () => 'tbl',
      transactWrite: jest.fn(),
    };
    const events = { publishStudentUpdated: async () => undefined };
    const s = new (StudentsService as any)(ddb, events, {}, {}, { invalidateScope: jest.fn() }, {}, {}) as any;
    s.dataScopeService = { resolveScope: async () => { if (role instanceof Error) throw role; return { type: 'school', role }; } };
    s.toStudentResponse = async (row: unknown) => row;
    await s.updateStudent('s', { guardians: sent().guardians.map((g) => ({ ...g, hasPortalAccess: false, canPickup: true })) }, ctx);
    return (updateItem.mock.calls[0] as any[])[4][':guardians'] as any[];
  };
  const sent = () => ({ guardians: [{ ...mother }, { guardianId: 'f', relationship: 'father', firstName: 'Ram', lastName: 'Rai' }] });

  it.each<[string, string | Error]>([['an office role', 'Staff'], ['a role that cannot be read', new Error('unread')]])('leaves the stored number and address in place for %s', async (_, role) => {
    const written = await write(role);
    expect(written[1]).toMatchObject({ phone: father.phone, address: father.address, contactRestricted: true });
  });

  it('writes what a record keeper sent', async () => {
    expect((await write('Principal'))[1].phone).toBeUndefined();
  });
});
