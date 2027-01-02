import { peopleAuditEventSchema } from '../../packages/shared-types/src/schemas/identity/people-audit.schema';
import { planCode, planRemoval, remove, restore, screenReport } from './staff-duplicate-remove';

const own = [
  { entityKey: 'STAFF#dup', entityType: 'STAFF', staffId: 'dup', email: 'x@pending.edforge.invalid', isActive: false, updatedAt: 't1' },
  { entityKey: 'STAFF#dup#ASSIGN#1', entityType: 'STAFF_ASSIGNMENT', staffId: 'dup', updatedAt: 't1' },
  { entityKey: 'OUTBOX#1', entityType: 'OUTBOX', kind: 'STAFF_STATUS_CHANGED', status: 'delivered', payload: { staffId: 'dup' }, createdAt: 't0' },
  { entityKey: 'AUDIT#PEOPLE#1', entityType: 'PEOPLE_AUDIT', target: { id: 'dup' } },
];
const tables = (identity: Array<Record<string, unknown> & { entityKey: string }>, academics: typeof identity = []) =>
  [{ table: 'identity', rows: identity }, { table: 'academics', rows: academics }];

describe('removing the empty side of an import duplicate', () => {
  it('takes its own rows, keeps the history and shows no id', () => {
    const plan = planRemoval(2, 'dup', tables(own));
    expect(plan.blockers).toEqual([]);
    expect(plan.remove.map((r) => r.entityKey)).toEqual(['OUTBOX#1', 'STAFF#dup', 'STAFF#dup#ASSIGN#1']);
    expect(plan.kept).toEqual(['PEOPLE_AUDIT']);
    expect(screenReport('test', [plan])).not.toContain('STAFF#');
  });

  it.each([
    ['a class names it', tables(own, [{ entityKey: 'SECTION#1', entityType: 'SECTION', staff: [{ staffId: 'dup' }] }])],
    ['it has a login', tables([{ ...own[0], userId: 'u1' }, ...own.slice(1)])],
    ['a real address', tables([{ ...own[0], email: 'a@school.org' }, ...own.slice(1)])],
    ['still on staff', tables([{ ...own[0], isActive: true, employmentStatus: 'active' }, ...own.slice(1)])],
    ['an unsent event', tables([own[0], { ...own[2], status: 'pending' }])],
    ['another identity row', tables([...own, { entityKey: 'STAFF#dup#LEAVE#1', entityType: 'LEAVE', staffId: 'dup' }])],
  ])('is blocked when %s', (_why, rows) => {
    expect(planRemoval(2, 'dup', rows).blockers).not.toEqual([]);
  });

  it('gives another code once a row changes', () => {
    const changed = [{ ...own[0], updatedAt: 't2' }, ...own.slice(1)];
    expect(planCode([planRemoval(2, 'dup', tables(own))])).not.toBe(planCode([planRemoval(2, 'dup', tables(changed))]));
  });

  it('gives the same code when a read returns the attributes in another order', () => {
    const flip = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(flip)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, flip(x)]))
          : v;
    const nested = own.map((r) => ({ ...r, extra: { first: 1, second: [{ a: 1, b: 2 }] } }));
    expect(planCode([planRemoval(2, 'dup', tables(flip(nested) as typeof own))])).toBe(planCode([planRemoval(2, 'dup', tables(nested))]));
  });

  it('deletes each row only as planned, in one transaction with its audit row', async () => {
    const send = jest.fn().mockResolvedValue({});
    await remove({ send } as never, 'T', 'school', planRemoval(2, 'dup', tables(own)));
    const items = send.mock.calls[0][0].input.TransactItems;
    expect(items).toHaveLength(4);
    expect(items[0].Delete.ExpressionAttributeValues).toEqual({ ':g': 'delivered' });
    expect(items[1].Delete.ExpressionAttributeValues).toEqual({ ':g': 't1' });
    // The Activity page reads `subject` unguarded on every row.
    expect(peopleAuditEventSchema.safeParse(items[3].Put.Item).success).toBe(true);
    expect(items[3].Put.Item.subject).toEqual({ staffId: 'dup' });
  });

  it('puts rows back without overwriting', async () => {
    const send = jest.fn().mockRejectedValueOnce(Object.assign(new Error(), { name: 'ConditionalCheckFailedException' })).mockResolvedValue({});
    const lines: string[] = [];
    await restore({ send } as never, 'T', own.slice(0, 2), (l) => lines.push(l));
    expect(send.mock.calls[1][0].input.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(lines).toEqual(['put back 1 of 2 rows; the rest were already there']);
  });
});
