/**
 * #1569 BA15 — `GET /schools` pages with a real cursor (the last school id returned,
 * over the list in school-id order) and, with `include=currentYear`, carries each
 * school's current academic year from the same partition read.
 */
import { BadRequestException } from '@nestjs/common';
import { SchoolsService } from './schools.service';

const TENANT = 'tenant-1';
const ids = ['s-1', 's-2', 's-3', 's-4', 's-5'];
const school = (schoolId: string, extra: Record<string, unknown> = {}) => ({
  schoolId, name: `School ${schoolId}`, entityType: 'SCHOOL', tenantId: TENANT, isActive: true, status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra,
});
const year = (schoolId: string, yearId: string, extra: Record<string, unknown> = {}) => ({
  entityType: 'ACADEMIC_YEAR', tenantId: TENANT, schoolId, yearId, name: `AY ${yearId}`, status: 'active',
  startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true, isActive: true, ...extra,
});
const ctx = { userId: 'u', tenantId: TENANT, email: 'u@example.test', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as any;

function build(rows: unknown[]) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items: rows, lastEvaluatedKey: undefined }),
  };
  const service = new (SchoolsService as any)(ddb, {}, {}, {}, {}) as SchoolsService;
  return { service, ddb };
}

describe('GET /schools cursor and current year (#1569 BA15)', () => {
  const rows = [...ids].reverse().map((id) => school(id));

  it('walks every school once, in school-id order, with the cursor from each page', async () => {
    const { service } = build(rows);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.listSchools(ctx, 2, undefined, undefined, { cursor });
      seen.push(...page.items.map((s) => s.schoolId));
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
      expect(page.hasMore).toBe(cursor !== undefined);
      pages += 1;
    } while (cursor);
    expect(seen).toEqual(ids);
    expect(pages).toBe(3);
  });

  it('a cursor naming a school that was since removed resumes after its position', async () => {
    const { service } = build(rows.filter((r) => r.schoolId !== 's-2'));
    const cursor = Buffer.from('s-2', 'utf8').toString('base64');
    const page = await service.listSchools(ctx, 10, undefined, undefined, { cursor });
    expect(page.items.map((s) => s.schoolId)).toEqual(['s-3', 's-4', 's-5']);
  });

  it('an empty cursor value is refused', async () => {
    const { service } = build(rows);
    await expect(service.listSchools(ctx, 2, undefined, undefined, { cursor: Buffer.from('', 'utf8').toString('base64') + '=' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('without include=currentYear the year rows are not asked for and no field is added', async () => {
    const { service, ddb } = build(rows);
    const page = await service.listSchools(ctx, 10);
    expect(ddb.query.mock.calls[0][3]).toBe('entityType = :entityType');
    expect(page.items[0]).not.toHaveProperty('currentYear');
  });

  it('with include=currentYear each school carries its current year, or null, from one read', async () => {
    const { service, ddb } = build([
      ...rows,
      year('s-1', 'y-1'),
      year('s-1', 'y-old', { isCurrent: false }),
      year('s-2', 'y-gone', { isActive: false }),
      year('s-3', 'y-3', { name: 'AY 2083' }),
    ]);
    const page = await service.listSchools(ctx, 10, undefined, undefined, { includeCurrentYear: true });
    expect(ddb.query).toHaveBeenCalledTimes(1);
    expect(ddb.query.mock.calls[0][3]).toContain('OR entityType = :yearType');
    const by = Object.fromEntries(page.items.map((s: any) => [s.schoolId, s.currentYear]));
    expect(by['s-1']).toEqual({ yearId: 'y-1', name: 'AY y-1', status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' });
    expect(by['s-2']).toBeNull();
    expect(by['s-3']).toMatchObject({ yearId: 'y-3', name: 'AY 2083' });
    expect(by['s-4']).toBeNull();
    expect(page.items).toHaveLength(5);
  });
});
