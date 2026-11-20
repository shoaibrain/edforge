import { guardianLinkResultSchema, guardianListItemSchema, guardianResponseSchema, studentResponseSchema } from './student.schema';
import { parentAccountResponseSchema, schoolUserLookupResponseSchema } from '../identity/user.schema';

describe('Platform Core S5 contracts (CORE-5.B02)', () => {
  const guardian = { relationship: 'mother', firstName: 'Asha', lastName: 'Rai', isPrimary: true, hasPortalAccess: true, canPickup: true };

  it('a guardian response may carry a link status, and parses without one', () => {
    expect(guardianResponseSchema.parse(guardian).linkStatus).toBeUndefined();
    expect(guardianResponseSchema.parse({ ...guardian, linkStatus: 'failed', linkFailureCode: 'IDENTITY_409' })).toMatchObject({ linkStatus: 'failed', linkFailureCode: 'IDENTITY_409' });
    expect(guardianResponseSchema.safeParse({ ...guardian, linkStatus: 'green' }).success).toBe(false);
  });

  it('the student response and the list item carry it too; the list still drops guardian PII', () => {
    const shape = studentResponseSchema.shape.guardians.unwrap().element;
    expect(shape.safeParse({ ...guardian, linkStatus: 'missing' }).success).toBe(true);
    expect(Object.keys(guardianListItemSchema.shape)).toEqual(expect.arrayContaining(['linkStatus', 'linkFailureCode']));
    expect(Object.keys(guardianListItemSchema.shape)).not.toContain('email');
  });

  it('a link result names the guardian and the outcome', () => {
    expect(guardianLinkResultSchema.parse({ guardianId: 'g1', linkStatus: 'invited', reused: false })).toEqual({ guardianId: 'g1', linkStatus: 'invited', reused: false });
  });

  it('the parent account response says whether it reused an account and sent an invite; the lookup gives the id and status only', () => {
    const base = { userId: 'u', email: 'p@x.test', firstName: 'A', lastName: 'B', globalRole: 'TenantUser', status: 'active', createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z', schoolId: 's', studentId: 'st', schoolRole: 'Parent' };
    expect(parentAccountResponseSchema.parse({ ...base, reused: true, inviteSent: false })).toMatchObject({ reused: true, inviteSent: false });
    expect(schoolUserLookupResponseSchema.parse({ userId: 'u', accountStatus: 'active', email: 'dropped' })).toEqual({ userId: 'u', accountStatus: 'active' });
  });
});
