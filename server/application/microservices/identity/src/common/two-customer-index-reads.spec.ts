/** These index keys name no customer, so each read has to. Two customers, one in the other's partition. */
import { CalendarDateService } from '../schools/calendar-date.service';


type Row = Record<string, unknown>;
const row = (tenantId: string, schoolId: string, date: string, extra: Row = {}): Row => ({ tenantId, schoolId, date, ...extra });

/** A GSI read that applies the `a = :x AND b <= :y` filters DynamoDB would. */
function index(rows: Row[]) {
  return {
    getClient: async () => ({}),
    queryGSI: jest.fn(async (_c, _i, _pk, _sk, _op, filter?: string, values: Row = {}, names: Record<string, string> = {}) => ({
      items: rows.filter((r) => (filter ?? '').split(' AND ').filter(Boolean).every((clause) => {
        const [left, op, right] = clause.split(' ');
        const a = r[names[left] ?? left] as string, b = values[right] as string;
        return op === '=' ? a === b : op === '>=' ? a >= b : a <= b;
      })),
      hasMore: false,
    })),
  };
}

const caller: any = { tenantId: 'customer-a', userId: 'u', jwtToken: 'j', globalRole: 'TenantAdmin' };

describe('index reads stay inside the caller\'s customer and school', () => {
  it('calendar dates by academic year', async () => {
    const service = Object.assign(Object.create(CalendarDateService.prototype), {
      dynamoDBClient: index([
        row('customer-a', 'school-a', '2026-04-14'),
        row('customer-a', 'school-a2', '2026-04-15'),
        row('customer-b', 'school-b', '2026-04-16'),
      ]),
      getFamilyViewerScope: async () => null,
      toCalendarDateResponse: (d: Row) => d,
    }) as CalendarDateService;

    for (const year of [{ academicYearId: 'year-b' }, { academicYearId: 'year-b', startDate: '2026-04-01', endDate: '2026-04-30' }]) {
      const out = await service.listCalendarDates('school-a', year as any, caller);
      expect(out.items.map((d: any) => d.date)).toEqual(['2026-04-14']);
    }
  });
});
