import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { StaffAttendanceKeys, StaffAttendanceService } from './staff-attendance.service';
import type { RequestContext } from '../common/entities/base.entity';

const admin: RequestContext = { userId: 'u1', tenantId: 't', email: 'kishor@school.np', globalRole: 'TenantAdmin', jwtToken: 'jwt', username: 'Kishor KC' } as RequestContext;
const staff = { ...admin, globalRole: 'User' } as unknown as RequestContext;
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

function build(opts: { features?: Record<string, boolean> | null; lead?: string[]; days?: unknown[] } = {}) {
  const config = opts.features === null ? null : { features: opts.features ?? { staffAttendance: true } };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(config),
    queryKeyRange: jest.fn().mockResolvedValue({ items: opts.days ?? [] }),
    updateItem: jest.fn().mockImplementation((_c, _t, key, _e, values) =>
      Promise.resolve({ entityKey: key, schoolId: values[':school'], date: values[':date'], entries: values[':entries'], markedBy: 'u1', markedByName: 'Kishor KC', markedAt: values[':now'], version: 1 }),
    ),
  };
  const scope = { leadSchools: jest.fn().mockResolvedValue(new Set(opts.lead ?? [])) };
  return { svc: new StaffAttendanceService(ddb as any, scope as any), ddb, scope };
}

describe('StaffAttendanceService', () => {
  describe('assertCanManage', () => {
    it('lets a TenantAdmin and a lead of the school through, refuses everyone else', async () => {
      await expect(build().svc.assertCanManage('sch', admin)).resolves.toBeUndefined();
      await expect(build({ lead: ['sch'] }).svc.assertCanManage('sch', staff)).resolves.toBeUndefined();
      await expect(build({ lead: ['other'] }).svc.assertCanManage('sch', staff)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('enabled', () => {
    it('is off unless the school turned it on, including rows made before the switch existed', async () => {
      expect(await build({ features: { staffAttendance: true } }).svc.enabled('sch', admin)).toBe(true);
      expect(await build({ features: { attendance: true } }).svc.enabled('sch', admin)).toBe(false);
    });
    it('404s an unknown school', async () => {
      await expect(build({ features: null }).svc.enabled('sch', admin)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('listRange', () => {
    it('reads the day rows between the two keys and says whether the feature is on', async () => {
      const { svc, ddb } = build({ features: { staffAttendance: false }, days: [{ schoolId: 'sch', date: '2026-11-26', entries: [], markedBy: 'u1', markedAt: 'x', version: 2 }] });
      const r = await svc.listRange('sch', '2026-11-16', '2026-11-27', admin);
      expect(ddb.queryKeyRange.mock.calls[0].slice(1, 4)).toEqual(['t', StaffAttendanceKeys.day('sch', '2026-11-16'), StaffAttendanceKeys.day('sch', '2026-11-27')]);
      expect(r).toEqual({ enabled: false, days: [expect.objectContaining({ date: '2026-11-26', version: 2 })] });
    });
    it('refuses a reversed or overlong range', async () => {
      await expect(build().svc.listRange('sch', '2026-11-27', '2026-11-16', admin)).rejects.toBeInstanceOf(BadRequestException);
      await expect(build().svc.listRange('sch', '2026-01-01', '2026-06-01', admin)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('markDay', () => {
    const entries = [{ staffId: S1, status: 'present' as const, checkIn: '09:55' }, { staffId: S2, status: 'on_leave' as const }];

    it('upserts the day row with the entries and who marked it', async () => {
      const { svc, ddb } = build();
      const r = await svc.markDay('sch', '2026-11-27', { entries }, admin, '2026-11-27');
      const [, tenant, key, expr, values, condition, names] = ddb.updateItem.mock.calls[0];
      expect(tenant).toBe('t');
      expect(key).toBe('SCHOOL#sch#STAFF_ATTENDANCE#2026-11-27');
      expect(expr).toContain('version = if_not_exists(version, :zero) + :one');
      expect(values[':entries']).toEqual(entries);
      expect(values[':byName']).toBe('Kishor KC');
      expect(condition).toBeUndefined();
      expect(names).toEqual({ '#date': 'date' });
      expect(r).toEqual(expect.objectContaining({ date: '2026-11-27', entries, version: 1 }));
    });

    it('refuses while the school has it turned off', async () => {
      const { svc, ddb } = build({ features: { staffAttendance: false } });
      await expect(svc.markDay('sch', '2026-11-27', { entries }, admin, '2026-11-27')).rejects.toBeInstanceOf(ConflictException);
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    it('takes tomorrow in UTC (today in Kathmandu) but nothing later', async () => {
      await expect(build().svc.markDay('sch', '2026-11-28', { entries }, admin, '2026-11-27')).resolves.toBeDefined();
      await expect(build().svc.markDay('sch', '2026-11-29', { entries }, admin, '2026-11-27')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a malformed date and a person listed twice', async () => {
      await expect(build().svc.markDay('sch', '27-11-2026', { entries }, admin, '2026-11-27')).rejects.toBeInstanceOf(BadRequestException);
      await expect(build().svc.markDay('sch', '2026-11-27', { entries: [entries[0], entries[0]] }, admin, '2026-11-27')).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
