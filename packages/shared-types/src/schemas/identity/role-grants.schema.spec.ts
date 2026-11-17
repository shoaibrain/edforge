import {
  peopleAuditEventSchema,
  peopleAuditQuerySchema,
  roleAssignmentResponseSchema,
  roleGrantSchema,
  userPermissionsResponseSchema,
} from './index';

describe('Platform Core S4 identity contracts (CORE-4.B00)', () => {
  const grant = { role: 'Parent', source: 'guardian', sourceId: 'link-1', grantedBy: 'u-admin', grantedAt: '2026-11-17T00:00:00.000Z' };

  it('a role grant names the role, its source and who granted it', () => {
    expect(roleGrantSchema.parse(grant)).toEqual(grant);
    expect(roleGrantSchema.safeParse({ ...grant, source: 'magic' }).success).toBe(false);
    expect(roleGrantSchema.safeParse({ ...grant, role: 'TenantAdmin' }).success).toBe(false);
  });

  it('a role assignment response may carry grants, and still parses without them', () => {
    const base = { userId: 'u', schoolId: 's', role: 'Teacher', isActive: true, assignedAt: '2026-11-17T00:00:00.000Z', assignedBy: 'a' };
    expect(roleAssignmentResponseSchema.parse(base).grants).toBeUndefined();
    expect(roleAssignmentResponseSchema.parse({ ...base, roles: ['Teacher', 'Parent'], grants: [grant] }).grants).toEqual([grant]);
  });

  it('the permissions response carries the per-school union beside the old shape', () => {
    const parsed = userPermissionsResponseSchema.parse({
      userId: 'u', globalRole: 'TenantUser', isFullAccess: false,
      schools: [{ schoolId: 's', roles: ['Teacher', 'Parent'], permissions: ['students:view'] }],
      schoolPermissions: [{ schoolId: 's', role: 'Teacher', defaultPermissions: ['students:view'], overrides: [] }],
    });
    expect(parsed.schools[0].roles).toEqual(['Teacher', 'Parent']);
  });

  it('a people audit row and its query', () => {
    const row = {
      auditId: 'a1', occurredAt: '2026-11-17T00:00:00.000Z', action: 'ROLE_ASSIGNED',
      actor: { userId: 'u-admin', kind: 'user' }, target: { type: 'ROLE_ASSIGNMENT', id: 'USER#u#ROLE#s' },
      subject: { userId: 'u', schoolId: 's' }, before: { roles: ['Teacher'] }, after: { roles: ['Teacher', 'Parent'] },
    };
    expect(peopleAuditEventSchema.parse(row)).toEqual(row);
    expect(peopleAuditEventSchema.safeParse({ ...row, target: { type: 'INVOICE', id: 'x' } }).success).toBe(false);
    expect(peopleAuditQuerySchema.parse({ userId: 'u', limit: '50' }).limit).toBe(50);
    expect(peopleAuditQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });
});
