/**
 * Lane H F1: a gregorian tenant's academic year carries no computed Bikram
 * Sambat dates; a Bikram Sambat tenant's still does.
 */
import { AcademicYearsService } from './academic-years.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import type { GlobalRole, RequestContext } from '../common/entities/base.entity';

const ctx: RequestContext = { userId: 'a-1', tenantId: 'tenant-1', email: '', globalRole: 'TenantAdmin' as GlobalRole, jwtToken: 'jwt' };
const row = (extra: Record<string, unknown> = {}) => ({
  tenantId: 'tenant-1', entityType: 'ACADEMIC_YEAR', schoolId: 'school-1', yearId: 'y1', name: '2026-27',
  startDate: '2026-08-24', endDate: '2027-06-11', status: 'planning', isCurrent: true, calendarType: 'semester',
  createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z', version: 1, entityKey: 'SCHOOL#school-1#YEAR#y1', ...extra,
});

function service(settings: unknown, year = row()) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === 'SETTINGS#WORKSPACE' ? settings : year)),
  };
  return new AcademicYearsService(ddb as never, new AuditedWriteService(ddb as never), { createSession: jest.fn() } as never);
}

describe('academic year response and the tenant calendar', () => {
  it('a gregorian tenant: no computed BS dates', async () => {
    const out = await service({ regional: { defaultCalendarSystem: 'gregorian' } }).getAcademicYear('school-1', 'y1', ctx);
    expect(out.startDateBS).toBeUndefined();
    expect(out.endDateBS).toBeUndefined();
  });

  it('a gregorian tenant still returns a stored BS hint as written', async () => {
    const out = await service({ regional: JSON.stringify({ defaultCalendarSystem: 'gregorian' }) }, row({ startDateBS: '2083/05/08' })).getAcademicYear('school-1', 'y1', ctx);
    expect(out.startDateBS).toBe('2083/05/08');
  });

  it('a Bikram Sambat tenant: BS dates are computed', async () => {
    const out = await service({ regional: { defaultCalendarSystem: 'bikram_sambat' } }).getAcademicYear('school-1', 'y1', ctx);
    expect(out.startDateBS).toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
  });

  it('settings not readable or unset: unchanged (computed)', async () => {
    const out = await service(null).getAcademicYear('school-1', 'y1', ctx);
    expect(out.startDateBS).toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
  });
});
