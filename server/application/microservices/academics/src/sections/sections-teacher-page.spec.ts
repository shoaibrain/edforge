/** #1807: a teacher's class list never comes back as an empty page that says there is more. */
import { SectionsService } from './sections.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const school = Array.from({ length: 120 }, (_, i) => ({
  entityType: 'SECTION', isActive: true, schoolId: 's', courseId: 'c', sectionId: id(i), entityKey: `SECTION#s#${id(i)}`,
  gsi1pk: GSIKeyBuilder.schoolScope('t', 's'), gsi1sk: `SECTION#${id(i)}`, tenantId: 't',
}));
const mine = [3, 47, 80, 101, 119].map(id);

function make() {
  // A partition read honours Limit before the filter, like DynamoDB: `pageSize` rows, then the key of the last one read.
  const queryGSI = jest.fn(async (_c, _i, _pk, _p, _op, _f, _v, _n, pageSize: number, _asc, startKey?: { gsi1sk: string }) => {
    const from = startKey ? school.findIndex((s) => s.gsi1sk === startKey.gsi1sk) + 1 : 0;
    const items = school.slice(from, from + pageSize);
    const last = items.at(-1);
    return { items, lastEvaluatedKey: from + pageSize < school.length && last ? { tenantId: 't', entityKey: last.entityKey, gsi1pk: last.gsi1pk, gsi1sk: last.gsi1sk } : undefined, hasMore: false };
  });
  const dynamo = { getClient: jest.fn().mockResolvedValue({}), queryGSI, queryGSIFilled: jest.fn() };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'section', sectionIds: mine }),
    isSectionInScope: (sc: any, sid: string) => sc.sectionIds.includes(sid),
  };
  return { svc: new SectionsService(dynamo as any, {} as any, {} as any, dataScope as any, {} as any), dynamo };
}

describe('listSections for a teacher (#1807)', () => {
  it('limit=30 returns all five of the teacher\'s classes on the first page, with a total and no hasMore', async () => {
    const { svc, dynamo } = make();
    const page = await svc.listSections('s', ctx, 30);
    expect(page.items.map((s: any) => s.sectionId)).toEqual(mine);
    expect(page).toMatchObject({ hasMore: false, total: 5 });
    expect(dynamo.queryGSIFilled).not.toHaveBeenCalled();
  });

  it('limit=2 pages through them with a cursor and never returns an empty page with hasMore', async () => {
    const { svc } = make();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page: any = await svc.listSections('s', ctx, 2, cursor);
      expect(page.items.length > 0 || !page.hasMore).toBe(true);
      seen.push(...page.items.map((s: any) => s.sectionId));
      if (!page.hasMore) break;
      cursor = page.lastEvaluatedKey;
    }
    expect(seen).toEqual(mine);
  });
});
