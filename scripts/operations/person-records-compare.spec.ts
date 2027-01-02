import { comparePersonRows, countsOf, loadPersonRows, parseArgs, type PersonRows } from './person-records-compare';
import { createContactEntity, createStudentContactEntity } from '../../server/application/microservices/academics/src/common/entities/contact.entity';

const T = 't-1';
const guardian = (over: Record<string, unknown> = {}) => ({
  guardianId: 'g-1', contactId: 'c-1', relationship: 'father', firstName: 'Sam', lastName: 'Reed', phone: '5550100',
  isPrimary: true, hasPortalAccess: false, canPickup: true, ...over,
});
const student = (studentId: string, guardians: unknown[], over: Record<string, unknown> = {}) => ({
  tenantId: T, studentId, primarySchoolId: 'school-1', guardians, ...over,
}) as never;
const contact = createContactEntity(T, 'c-1', { firstName: 'Sam', lastName: 'Reed', phone: '5550100' }, { createdBy: 'u', now: '2027-01-01' });
const association = (studentId: string, over: Record<string, unknown> = {}) =>
  createStudentContactEntity(T, studentId, 'school-1', 'c-1', guardian(over) as never, { createdBy: 'u', now: '2027-01-01' });
const rows = (over: Partial<PersonRows> = {}): PersonRows => ({
  students: [student('s-1', [guardian()])], contacts: [contact], associations: [association('s-1')], families: [], staff: [], users: [], ...over,
});

describe('person records compare', () => {
  it('finds nothing when every copy agrees', () => {
    const families = [{ familyId: 'f-1', payerContactId: 'c-1', isActive: true, primaryContact: { name: 'Sam Reed', phone: '5550100' } }] as never[];
    expect(comparePersonRows(rows({ families }))).toEqual([]);
  });

  it('reports a guardian with no contact, and one whose contact is closed', () => {
    const students = [student('s-1', [guardian({ contactId: undefined })]), student('s-2', [guardian({ contactId: 'c-gone' })])];
    expect(countsOf(comparePersonRows(rows({ students, associations: [] })))).toEqual({ 'guardian-without-contact': 1, 'guardian-contact-missing': 1 });
  });

  it('names the fields that differ and never their values', () => {
    const students = [student('s-1', [guardian()]), student('s-2', [guardian({ phone: '5550199' })])];
    const found = comparePersonRows(rows({ students, associations: [association('s-1'), association('s-2')] }));
    expect(found).toEqual([
      { kind: 'guardian-differs-from-contact', studentId: 's-2', guardianId: 'g-1', contactId: 'c-1', fields: ['phone'] },
      { kind: 'siblings-disagree', contactId: 'c-1', fields: ['phone'] },
    ]);
    expect(JSON.stringify(found)).not.toContain('5550199');
  });

  it('reports an association the student row has moved past', () => {
    const students = [student('s-1', [guardian({ hasPortalAccess: true, contactRestricted: true })])];
    expect(comparePersonRows(rows({ students }))).toEqual([
      expect.objectContaining({ kind: 'association-differs', fields: ['contactRestricted', 'hasPortalAccess'] }),
    ]);
  });

  it('reports a missing association and one left on a merged student', () => {
    const students = [student('s-1', [guardian()]), student('s-2', [guardian()], { mergedIntoStudentId: 's-1' })];
    const found = comparePersonRows(rows({ students, associations: [association('s-2')] }));
    expect(countsOf(found)).toEqual({ 'association-missing': 1, 'association-stale': 1 });
  });

  it('reports payer details and staff logins that disagree', () => {
    const families = [{ familyId: 'f-1', payerContactId: 'c-1', isActive: true, primaryContact: { name: 'Sam Reed', phone: '1' } }] as never[];
    const staff = [
      { staffId: 'st-1', userId: 'u-1', firstName: 'Ana', lastSurname: 'Cole', email: 'A@x.test' },
      { staffId: 'st-2', userId: 'u-gone' },
      { staffId: 'st-3' },
    ] as never[];
    const users = [{ userId: 'u-1', firstName: 'Anna', lastName: 'Cole', email: 'a@x.test' }] as never[];
    expect(comparePersonRows(rows({ families, staff, users }))).toEqual([
      { kind: 'family-payer-differs', familyId: 'f-1', contactId: 'c-1', fields: ['phone'] },
      { kind: 'staff-differs-from-login', staffId: 'st-1', fields: ['firstName'] },
      { kind: 'staff-login-missing', staffId: 'st-2' },
    ]);
  });

  it('only queries, each time for the one tenant', async () => {
    const send = jest.fn(async (cmd: { constructor: { name: string }; input: { ExpressionAttributeValues: Record<string, string> } }) => {
      expect(cmd.constructor.name).toBe('QueryCommand');
      expect(cmd.input.ExpressionAttributeValues[':tenant']).toBe(T);
      return { Items: [] };
    });
    await loadPersonRows({ send } as never, { tenant: T, table: 'a', identityTable: 'i' });
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('needs a tenant and a region', () => {
    expect(() => parseArgs(['--region', 'r'])).toThrow('--tenant');
    expect(parseArgs(['--region', 'r', '--tenant', T]).table).toBe('edforge-academics-basic');
  });

  it('reports records that look like one person and are not joined, ids only', () => {
    const staff = [
      { staffId: 'st-1', firstName: 'Ana', lastSurname: 'Cole', email: 'ana@x.test', phone: '+977 980-0000001' },
      { staffId: 'st-2', firstName: 'ana ', lastSurname: 'Cole', email: 'other@x.test' },
    ] as never[];
    const users = [
      { userId: 'u-admin', firstName: '', lastName: '', email: 'ANA@x.test' },
      { userId: 'u-old', firstName: 'Bo', lastName: 'Lee', email: 'bo@x.test', phone: '9800000001' },
    ] as never[];
    const found = comparePersonRows(rows({ staff, users }));
    expect(found).toEqual([
      { kind: 'unjoined-staff-and-login', staffId: 'st-1', userId: 'u-admin', fields: ['email'] },
      { kind: 'unjoined-staff-and-login', staffId: 'st-1', userId: 'u-old', fields: ['phone'] },
      { kind: 'possible-duplicate-staff', staffId: 'st-1', otherStaffId: 'st-2', fields: ['name'] },
    ]);
    expect(JSON.stringify(found)).not.toContain('x.test');
  });

  it('does not match on empty values or report a joined pair as unjoined', () => {
    const staff = [{ staffId: 'st-1', userId: 'u-1', firstName: 'Ana', lastSurname: 'Cole', email: 'a@x.test' }] as never[];
    const users = [{ userId: 'u-1', firstName: 'Ana', lastName: 'Cole', email: 'a@x.test' }, { userId: 'u-2', firstName: '', lastName: '', email: 'b@x.test' }] as never[];
    expect(comparePersonRows(rows({ staff, users }))).toEqual([]);
  });
});
