import { contactLoginClears, contactLoginSet } from './contact-login';
import { guardianLinkTransaction } from '../guardian-link-transaction';

const T = 'tenant-1';
const C1 = 'c1c1c1c1-0000-4000-8000-000000000001';
const NOW = '2026-12-08T00:00:00.000Z';
const guardian = (guardianId: string, over: Record<string, unknown> = {}) => ({
  guardianId, relationship: 'mother', firstName: 'Sita', lastName: 'Rai', isPrimary: true, hasPortalAccess: false, canPickup: true, ...over,
}) as any;

function reader(contact: unknown, associations: unknown[], students: unknown[]) {
  return {
    getItem: jest.fn().mockResolvedValue(contact),
    queryGSI: jest.fn().mockResolvedValue({ items: associations }),
    batchGetItems: jest.fn().mockResolvedValue(students),
  };
}
const assoc = (studentId: string) => ({ entityType: 'STUDENT_CONTACT', studentId, contactId: C1, isActive: true });

describe('contact login sync (#1625)', () => {
  it('linking a guardian with a Contact sets the Contact login in the same transaction', () => {
    const student = { studentId: 's1', primarySchoolId: 'sc', version: 2, guardians: [guardian('g1', { contactId: C1 })] };
    const { items } = guardianLinkTransaction({ table: 'tbl', tenantId: T, student, guardianIndex: 0, userId: 'u-9', linkedBy: 'admin', now: NOW });
    expect(items).toContainEqual(contactLoginSet('tbl', T, C1, 'u-9', NOW));
    expect(contactLoginSet('tbl', T, C1, 'u-9', NOW).Update).toMatchObject({
      Key: { tenantId: T, entityKey: `CONTACT#${C1}` }, ConditionExpression: 'attribute_exists(entityKey)', ExpressionAttributeValues: { ':uid': 'u-9' },
    });
    const plain = guardianLinkTransaction({ table: 'tbl', tenantId: T, student: { ...student, guardians: [guardian('g1')] }, guardianIndex: 0, userId: 'u-9', linkedBy: 'admin', now: NOW });
    expect(plain.items.some((i) => i.Update?.Key?.entityKey?.startsWith('CONTACT#'))).toBe(false);
  });

  it('unlinking clears the login when no other child of the contact is linked to that user', async () => {
    const ddb = reader({ contactId: C1, loginUserId: 'u-9' }, [assoc('s1'), assoc('s2')], [{ studentId: 's2', guardians: [guardian('g2', { contactId: C1 })] }]);
    const items = await contactLoginClears(ddb as never, {} as never, 'tbl', T, 's1', [guardian('g1', { contactId: C1, userId: 'u-9' })], NOW);
    expect(items).toEqual([{ Update: expect.objectContaining({
      Key: { tenantId: T, entityKey: `CONTACT#${C1}` }, UpdateExpression: 'SET updatedAt = :now REMOVE loginUserId', ConditionExpression: 'loginUserId = :uid',
    }) }]);
    expect(ddb.queryGSI.mock.calls[0].slice(1, 7)).toEqual(['GSI2', `CONTACT#${C1}`, 'STUDENT#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': T }]);
  });

  it('keeps the login while a sibling row is still linked, or when the contact names someone else', async () => {
    const linkedSibling = reader({ contactId: C1, loginUserId: 'u-9' }, [assoc('s1'), assoc('s2')], [{ studentId: 's2', guardians: [guardian('g2', { contactId: C1, userId: 'u-9' })] }]);
    expect(await contactLoginClears(linkedSibling as never, {} as never, 'tbl', T, 's1', [guardian('g1', { contactId: C1, userId: 'u-9' })], NOW)).toEqual([]);
    const relinked = reader({ contactId: C1, loginUserId: 'u-other' }, [], []);
    expect(await contactLoginClears(relinked as never, {} as never, 'tbl', T, 's1', [guardian('g1', { contactId: C1, userId: 'u-9' })], NOW)).toEqual([]);
    expect(relinked.queryGSI).not.toHaveBeenCalled();
    const noContact = reader(undefined, [], []);
    expect(await contactLoginClears(noContact as never, {} as never, 'tbl', T, 's1', [guardian('g1', { userId: 'u-9' })], NOW)).toEqual([]);
    expect(noContact.getItem).not.toHaveBeenCalled();
  });
});
