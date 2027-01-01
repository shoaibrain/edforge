import { associationPortalItems } from './association-link';

const T = 't-1';
const guardian = (over: Record<string, unknown> = {}) => ({ guardianId: 'g-1', contactId: 'c-1', hasPortalAccess: false, ...over }) as never;

const run = (before: never[], after: never[], association: unknown = { isActive: true }) => {
  const getItem = jest.fn(async () => association);
  return associationPortalItems({ getItem } as never, {} as never, 'tbl', T, 's-1', before, after, 'u-1', '2027-01-01T00:00:00Z')
    .then((items) => ({ items, getItem }));
};

describe('association portal facts', () => {
  it('writes a link that gained portal access', async () => {
    const { items } = await run([guardian()], [guardian({ hasPortalAccess: true, linkStatus: 'invited' })]);
    expect(items).toHaveLength(1);
    expect(items[0].Update).toMatchObject({
      Key: { tenantId: T, entityKey: 'STUDENT_CONTACT#s-1#c-1' },
      UpdateExpression: 'SET hasPortalAccess = :access, updatedAt = :now, updatedBy = :by, linkStatus = :status REMOVE portalIntent',
      ConditionExpression: 'attribute_exists(entityKey)',
    });
  });

  it('reads and writes nothing when the portal facts did not change', async () => {
    const { items, getItem } = await run([guardian()], [guardian({ firstName: 'Sam' })]);
    expect(items).toEqual([]);
    expect(getItem).not.toHaveBeenCalled();
  });

  it('never blocks the student write for a guardian with no live association', async () => {
    for (const association of [null, { isActive: false }]) {
      const { items } = await run([guardian()], [guardian({ hasPortalAccess: true })], association);
      expect(items).toEqual([]);
    }
  });
});
