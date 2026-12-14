/**
 * #1723 — starting a year is several writes (year, terms, holiday blocks).
 * A failure partway leaves part of the setup written; running the same setup
 * again must fill only what is missing and say which rows already existed.
 */
import { AcademicYearsService } from './academic-years.service';
import { CalendarBlockService } from '../calendar-blocks/calendar-block.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const ctx: RequestContext = { tenantId: TENANT, userId: 'u', email: 'a@b.c', globalRole: 'TenantAdmin', jwtToken: 'j' };

function table() {
  const rows = new Map<string, Record<string, any>>();
  let failNextPutOf: string | undefined;
  const put = (item: Record<string, any>, condition?: string) => {
    if (failNextPutOf && item.entityType === failNextPutOf) {
      failNextPutOf = undefined;
      throw Object.assign(new Error('network dropped'), { name: 'TimeoutError' });
    }
    if (condition === 'attribute_not_exists(entityKey)' && rows.has(item.entityKey)) {
      throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
    }
    rows.set(item.entityKey, item);
  };
  const ddb: Record<string, any> = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key) ?? null),
    putItem: jest.fn(async (_c: unknown, item: Record<string, any>, condition?: string) => put(item, condition)),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key)),
    transactWrite: jest.fn(async (_c: unknown, items: Array<Record<string, any>>) => {
      for (const it of items) if (it.Put) put(it.Put.Item, it.Put.ConditionExpression);
    }),
    batchWriteItems: jest.fn(async () => undefined),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string, _f?: string, values?: Record<string, unknown>) => ({
      items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix) && (!values?.[':entityType'] || r.entityType === values[':entityType'])),
      hasMore: false,
    })),
    queryGSI: jest.fn(async (_c: unknown, _i: string, pk: string) => ({
      items: [...rows.values()].filter((r) => r.gsi1pk === pk),
      hasMore: false,
    })),
  };
  ddb.queryFilled = DynamoDBClientService.prototype.queryFilled.bind(ddb);
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  const years = new AcademicYearsService(ddb as never, audit as never);
  const blocks = new CalendarBlockService(ddb as never, audit as never, years);
  return { rows, years, blocks, failNext: (entityType: string) => { failNextPutOf = entityType; } };
}

const TERMS = [
  { name: 'First Term', termType: 'semester', sequence: 1, startDate: '2027-04-14', endDate: '2027-09-30' },
  { name: 'Second Term', termType: 'semester', sequence: 2, startDate: '2027-10-01', endDate: '2028-04-12' },
] as const;
const HOLIDAYS = [
  { name: 'Dashain', startDate: '2027-10-08', endDate: '2027-10-16' },
  { name: 'Tihar', startDate: '2027-10-28', endDate: '2027-11-01' },
];

/** The setup as the year screen sends it: year, then each term, then each holiday. */
async function startYear(t: ReturnType<typeof table>) {
  const year = await t.years.createAcademicYear(SCHOOL, { name: '2084', startDate: '2027-04-14', endDate: '2028-04-12' } as never, ctx);
  const terms = [];
  for (const term of TERMS) terms.push(await t.years.createGradingPeriod(SCHOOL, year.yearId, term as never, ctx));
  const holidays = [];
  for (const h of HOLIDAYS) {
    holidays.push(await t.blocks.createBlock({
      schoolId: SCHOOL, academicYearId: year.yearId, blockName: h.name, blockDescriptor: 'holiday_break',
      startDate: h.startDate, endDate: h.endDate, childEventType: 'holiday',
    } as never, ctx));
  }
  return { year, terms, holidays };
}

const count = (rows: Map<string, Record<string, any>>, entityType: string) => [...rows.values()].filter((r) => r.entityType === entityType).length;

describe('#1723 — a year start that fails partway can be run again', () => {
  it('a retry after a failed term, then a failed holiday, adds only what is missing, and reports the rest as existing', async () => {
    const t = table();
    t.failNext('TERM');
    await expect(startYear(t)).rejects.toThrow('network dropped');
    expect(count(t.rows, 'ACADEMIC_YEAR')).toBe(1);
    expect(count(t.rows, 'TERM')).toBe(0);

    t.failNext('CALENDARBLOCK');
    await expect(startYear(t)).rejects.toThrow('network dropped');
    expect(count(t.rows, 'TERM')).toBe(2);
    expect(count(t.rows, 'CALENDARBLOCK')).toBe(0);

    const done = await startYear(t);
    expect(done.year.alreadyExisted).toBe(true);
    expect(done.terms.map((x) => x.alreadyExisted)).toEqual([true, true]);
    expect(done.holidays.map((x) => x.alreadyExisted)).toEqual([undefined, undefined]);
    expect(count(t.rows, 'ACADEMIC_YEAR')).toBe(1);
    expect(count(t.rows, 'TERM')).toBe(2);
    expect(count(t.rows, 'CALENDARBLOCK')).toBe(2);
  });

  it('running a finished setup again writes nothing and marks every row as existing', async () => {
    const t = table();
    await startYear(t);
    const before = t.rows.size;
    const again = await startYear(t);
    expect(t.rows.size).toBe(before);
    expect([again.year, ...again.terms, ...again.holidays].every((x) => x.alreadyExisted === true)).toBe(true);
  });

  it('a different year or term on the same dates is still refused as an overlap', async () => {
    const t = table();
    await startYear(t);
    await expect(t.years.createAcademicYear(SCHOOL, { name: 'Other', startDate: '2027-04-14', endDate: '2028-04-12' } as never, ctx))
      .rejects.toBeDefined();
    const yearId = [...t.rows.values()].find((r) => r.entityType === 'ACADEMIC_YEAR')!.yearId;
    await expect(t.years.createGradingPeriod(SCHOOL, yearId, { ...TERMS[0], name: 'Another' } as never, ctx)).rejects.toBeDefined();
  });
});
