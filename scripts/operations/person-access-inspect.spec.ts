import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { detailReport, inspectAccess, parseArgs, readOnly, screenReport, toAccount, type AccessRows } from './person-access-inspect';

const NOW = new Date('2027-01-01T00:00:00Z');
const user = (userId: string, over: Record<string, unknown> = {}) => ({
  userId, cognitoUsername: userId, email: `${userId}@x.test`, firstName: 'Ana', lastName: userId, status: 'active', globalRole: 'TenantUser', ...over,
});
const staff = (staffId: string, over: Record<string, unknown> = {}) => ({
  staffId, firstName: 'Sam', lastSurname: staffId, email: `${staffId}@x.test`, employmentStatus: 'active', ...over,
});
const account = (sub: string, over: Record<string, unknown> = {}) => ({ sub, username: sub, email: `${sub}@x.test`, enabled: true, role: 'TenantUser', ...over });
const role = (userId: string, name: string, over: Record<string, unknown> = {}) => ({
  userId, schoolId: 'sc-1', role: name, isActive: true, assignedBy: 'a', assignedAt: '2026-01-01', ...over,
});
const rows = (over: Record<string, unknown> = {}) =>
  ({ students: [], contacts: [], associations: [], families: [], staff: [], users: [], roles: [], assignments: [], accounts: [], ...over }) as unknown as AccessRows;
const kinds = (r: AccessRows) => inspectAccess(r, NOW).findings.map((f) => f.kind).sort();

describe('person access inspection', () => {
  it('finds nothing on a joined, active staff member', () => {
    const r = rows({ users: [user('u1', { firstName: 'Sam', lastName: 'st1', email: 'st1@x.test' })], accounts: [account('u1', { email: 'st1@x.test' })], staff: [staff('st1', { userId: 'u1' })], roles: [role('u1', 'Teacher')] });
    expect(kinds(r)).toEqual([]);
  });

  it('counts staff with no login and marks a same-name login on another email as possible', () => {
    const r = rows({ users: [user('u1', { firstName: 'Sam', lastName: 'Lee' })], accounts: [account('u1')], staff: [staff('st1', { lastSurname: 'Lee' }), staff('st2')] });
    const result = inspectAccess(r, NOW);
    expect(result.totals['staff records with no login']).toBe(2);
    expect(result.findings).toEqual([{ kind: 'unjoined-staff-and-login', staffId: 'st1', userId: 'u1', fields: ['name'], possible: true }]);
  });

  it('reports access left on after a login or a job ended', () => {
    const r = rows({
      users: [user('u1', { status: 'inactive' }), user('u2', { firstName: 'Sam', lastName: 'st2', email: 'st2@x.test' })],
      accounts: [account('u1'), account('u2', { email: 'st2@x.test' })],
      staff: [staff('st2', { userId: 'u2', employmentStatus: 'terminated' })],
      roles: [role('u1', 'Parent'), role('u2', 'Teacher'), role('gone', 'Principal')],
      assignments: [{ staffId: 'st2', schoolId: 'sc-1', assignmentStatus: 'active' }],
    });
    expect(kinds(r)).toEqual([
      'disabled-login-can-still-sign-in', 'ended-staff-can-still-sign-in', 'ended-staff-still-assigned',
      'parent-role-without-a-child', 'role-on-disabled-login', 'role-without-login-record', 'staff-role-after-job-ended',
    ]);
  });

  it('reports sign-in accounts that disagree with the login records', () => {
    const r = rows({
      users: [user('u1'), user('u2')],
      accounts: [account('u1', { role: 'TenantAdmin', enabled: false, email: 'other@x.test' }), account('stray')],
    });
    expect(kinds(r)).toEqual([
      'account-role-differs-from-sign-in', 'admin-role-on-disabled-login', 'login-email-differs-from-sign-in', 'login-record-without-sign-in-account',
      'login-shown-active-but-sign-in-off', 'sign-in-account-without-login-record',
    ]);
  });

  it('reports the account-wide admin role on a disabled login and on one never used', () => {
    const r = rows({
      users: [
        user('u1', { status: 'inactive', globalRole: 'TenantAdmin' }),
        user('u2', { status: 'pending', globalRole: 'TenantAdmin' }),
        user('u3', { globalRole: 'TenantAdmin', lastLoginAt: '2026-12-01', accessEndedAt: 1 }),
      ],
      accounts: [account('u1', { enabled: false, role: 'TenantAdmin' }), account('u2', { role: 'TenantAdmin' }), account('u3', { role: 'TenantAdmin' })],
    });
    expect(inspectAccess(r, NOW).findings.map((f) => [f.kind, f.userId])).toEqual([
      ['admin-role-on-disabled-login', 'u1'],
      ['admin-login-never-used', 'u2'],
    ]);
  });

  it('reports parent records against logins, and a staff role nobody\'s staff record explains', () => {
    const r = rows({
      users: [user('u1', { firstName: 'Pat', lastName: 'Roe', phone: '9800000001' }), user('u2')],
      accounts: [account('u1'), account('u2')],
      contacts: [{ contactId: 'c1', firstName: 'Pat', lastName: 'Roe', phone: '9800000001' }, { contactId: 'c2', firstName: 'Kim', lastName: 'Roe', loginUserId: 'u2' }],
      roles: [role('u2', 'Teacher'), role('u2', 'Parent', { schoolId: 'sc-2' })],
    });
    expect(kinds(r)).toEqual(['parent-differs-from-login', 'staff-role-without-staff-record', 'unjoined-parent-and-login']);
  });

  it('puts no id, name, email or phone on the screen, and names in the private list', () => {
    const r = rows({ users: [user('u1', { status: 'inactive', phone: '9800000001' })], accounts: [account('u1')] });
    const result = inspectAccess(r, NOW);
    expect(screenReport('test', result)).not.toMatch(/u1|Ana|x\.test|9800000001/);
    expect(JSON.stringify(detailReport(r, result))).toContain('Ana u1 <u1@x.test>');
  });

  it('refuses anything but a read before it is sent', () => {
    const sent: string[] = [];
    const client = readOnly({ send: (c: { constructor: { name: string } }) => sent.push(c.constructor.name) });
    client.send(new GetCommand({ TableName: 't', Key: {} }) as never);
    expect(() => client.send(new PutCommand({ TableName: 't', Item: {} }) as never)).toThrow('not a read');
    expect(sent).toEqual(['GetCommand']);
  });

  it('reads a Cognito user and refuses bad arguments', () => {
    expect(toAccount({ Username: 'n', Enabled: false, Attributes: [{ Name: 'sub', Value: 's' }, { Name: 'custom:tenantId', Value: 't' }] }))
      .toEqual({ username: 'n', sub: 's', email: '', enabled: false, role: '', tenantId: 't' });
    expect(() => parseArgs(['--region', 'r'])).toThrow('--tenant');
    expect(() => parseArgs(['--apply', 'x'])).toThrow('Unknown');
  });
});
