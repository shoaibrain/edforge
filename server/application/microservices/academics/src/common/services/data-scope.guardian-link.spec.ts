/**
 * CORE-5.B05 (GP-04) — parent scope from the parent's `GUARDIAN_LINK#` rows,
 * each checked against the student row, behind `guardianLinkIndexRead`. With
 * the flag off the roster is read page by page, so a child beyond the first
 * page is still visible; student scope pages the same way.
 */
import { DataScopeService } from './data-scope.service';
import type { RequestContext } from '../entities';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const PARENT = 'parent-1';
const ctx = { userId: PARENT, tenantId: T, role: 'StandardUser', jwtToken: 'j', email: 'p@example.test', emailVerified: true } as RequestContext;

type Row = Record<string, any>;
const student = (studentId: string, over: Row = {}): Row => ({
  tenantId: T, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, primarySchoolId: SCHOOL,
  guardians: [{ guardianId: `g-${studentId}`, userId: PARENT }], ...over,
});
const link = (studentId: string, userId = PARENT): Row => ({
  tenantId: T, entityKey: `GUARDIAN_LINK#${userId}#${studentId}`, entityType: 'GUARDIAN_LINK', userId, studentId,
});
const cursor = (n: number) => Buffer.from(JSON.stringify({ n })).toString('base64');

function build(opts: { role?: string; roster?: Row[][]; links?: Row[][]; rows?: Row[] }) {
  const roster = opts.roster ?? [[]];
  const links = opts.links ?? [[]];
  const byKey = new Map((opts.rows ?? []).map((r) => [r.entityKey, r]));
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (...args: any[]) => {
      const startKey = args[10];
      const i = startKey ? startKey.n : 0;
      return { items: roster[i] ?? [], lastEvaluatedKey: i + 1 < roster.length ? cursor(i + 1) : undefined, hasMore: i + 1 < roster.length };
    }),
    query: jest.fn(async (...args: any[]) => {
      const startKey = args[7];
      const i = startKey ? startKey.n : 0;
      return { items: links[i] ?? [], lastEvaluatedKey: i + 1 < links.length ? cursor(i + 1) : undefined, hasMore: i + 1 < links.length };
    }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => byKey.get(key) ?? null),
  };
  const identity = { getUserRole: jest.fn().mockResolvedValue({ role: opts.role ?? 'Parent' }) };
  return { svc: new DataScopeService(identity as never, dynamo as never), dynamo };
}

const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { guardianLinkIndexRead: 'on' } }); };

describe('parent scope from guardian link rows (CORE-5.B05)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  describe('flag off', () => {
    it('a child beyond the first roster page is visible', async () => {
      const { svc, dynamo } = build({ roster: [[student('s1'), student('x', { guardians: [] })], [student('s2')]] });
      const scope = await svc.resolveScope(PARENT, SCHOOL, ctx);
      expect(scope).toMatchObject({ type: 'student', role: 'Parent', studentIds: ['s1', 's2'] });
      expect(dynamo.queryGSI).toHaveBeenCalledTimes(2);
      expect(dynamo.query).not.toHaveBeenCalled();
    });

    it('student scope reads every roster page too', async () => {
      const { svc } = build({ role: 'Student', roster: [[student('s1', { portalUserId: 'other' })], [student('me', { portalUserId: PARENT })]] });
      await expect(svc.resolveScope(PARENT, SCHOOL, ctx)).resolves.toMatchObject({ role: 'Student', studentIds: ['me'] });
    });
  });

  describe('flag on', () => {
    beforeEach(flagOn);

    it('reads the parent\'s link rows, every page, and never the roster', async () => {
      const { svc, dynamo } = build({ links: [[link('s1')], [link('s2')]], rows: [student('s1'), student('s2')] });
      await expect(svc.resolveScope(PARENT, SCHOOL, ctx)).resolves.toMatchObject({ role: 'Parent', studentIds: ['s1', 's2'] });
      expect(dynamo.queryGSI).not.toHaveBeenCalled();
      expect(dynamo.query).toHaveBeenCalledTimes(2);
      expect(dynamo.query.mock.calls[0][2]).toBe(`GUARDIAN_LINK#${PARENT}#`);
    });

    it('a row is kept only when the student exists, is at this school and still names the parent', async () => {
      const { svc } = build({
        links: [[link('ok'), link('missing'), link('elsewhere'), link('unlinked')]],
        rows: [
          student('ok'),
          student('elsewhere', { primarySchoolId: 'school-2' }),
          student('unlinked', { guardians: [{ guardianId: 'g', userId: 'someone-else' }] }),
        ],
      });
      await expect(svc.resolveScope(PARENT, SCHOOL, ctx)).resolves.toMatchObject({ studentIds: ['ok'] });
    });

    it('a parent with no link rows has an empty scope', async () => {
      const { svc } = build({ links: [[]] });
      await expect(svc.resolveScope(PARENT, SCHOOL, ctx)).resolves.toMatchObject({ studentIds: [] });
    });

    it('invalidating the scope makes the next read see a new link', async () => {
      const rows = [student('s1'), student('s2')];
      const { svc, dynamo } = build({ links: [[link('s1')]], rows });
      await expect(svc.resolveScope(PARENT, SCHOOL, ctx)).resolves.toMatchObject({ studentIds: ['s1'] });
      dynamo.query.mockResolvedValueOnce({ items: [link('s1'), link('s2')], lastEvaluatedKey: undefined, hasMore: false });
      await expect(svc.resolveScope(PARENT, SCHOOL, ctx)).resolves.toMatchObject({ studentIds: ['s1'] });
      svc.invalidateScope(PARENT, SCHOOL);
      await expect(svc.resolveScope(PARENT, SCHOOL, ctx)).resolves.toMatchObject({ studentIds: ['s1', 's2'] });
    });
  });
});
