import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { StaffAttendanceKeys, StaffAttendanceService } from './staff-attendance.service';
import type { RequestContext } from '../common/entities/base.entity';

const admin: RequestContext = { userId: 'u1', tenantId: 't', email: 'kishor@school.np', globalRole: 'TenantAdmin', jwtToken: 'jwt', username: 'Kishor KC' } as RequestContext;
const staff = { ...admin, globalRole: 'User' } as unknown as RequestContext;
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

type Build = {
  features?: Record<string, boolean> | null;
  lead?: string[];
  days?: unknown[];
  regional?: Record<string, unknown> | string | null;
  tenant?: Record<string, unknown> | null;
  staffIds?: string[];
  update?: jest.Mock;
  stored?: unknown;
  leave?: Array<Record<string, unknown>>;
};

/** 2026-11-27 in Kathmandu (UTC+5:45) begins at 2026-11-26T18:15:00Z. */
const KTM_MIDNIGHT = Date.parse('2026-11-26T18:15:00Z');
const justBefore = new Date(KTM_MIDNIGHT - 60_000);
const justAfter = new Date(KTM_MIDNIGHT + 60_000);

function build(opts: Build = {}) {
  const config = opts.features === null ? null : { features: opts.features ?? { staffAttendance: true } };
  const settings = opts.regional === null ? null : { regional: opts.regional ?? { defaultTimezone: 'Asia/Kathmandu' } };
  const tenant = opts.tenant === undefined ? { archetype: 'PABSON', country: 'NPL' } : opts.tenant;
  const rows: Record<string, unknown> = { 'SETTINGS#WORKSPACE': settings, METADATA: tenant };
  if (opts.stored !== undefined) rows[StaffAttendanceKeys.day('sch', '2026-11-27')] = opts.stored;
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockImplementation((_c, _t, key: string) => Promise.resolve(key in rows ? rows[key] : config)),
    queryKeyRange: jest.fn().mockResolvedValue({ items: opts.days ?? [] }),
    updateItem: opts.update ?? jest.fn().mockImplementation((_c, _t, key, _e, values) =>
      Promise.resolve({ entityKey: key, schoolId: values[':school'], date: values[':date'], entries: values[':entries'], markedBy: 'u1', markedByName: 'Kishor KC', markedAt: values[':now'], version: 1 }),
    ),
  };
  const scope = { leadSchools: jest.fn().mockResolvedValue(new Set(opts.lead ?? [])) };
  const staffService = {
    schoolStaff: jest.fn().mockResolvedValue((opts.staffIds ?? [S1, S2]).map((staffId) => ({ staff: { staffId } }))),
  };
  // listSchoolLeave filters by status and date overlap itself; the fake does the same so the spec can hand it any rows.
  const leaveService = {
    listSchoolLeave: jest.fn().mockImplementation((_s, range: { from: string; to: string; status?: string }) => Promise.resolve({
      items: (opts.leave ?? []).filter((l) => (!range.status || l.status === range.status) && (l.startDate as string) <= range.to && (l.endDate as string) >= range.from),
      truncated: false,
    })),
  };
  return { svc: new StaffAttendanceService(ddb as any, scope as any, staffService as any, leaveService as any), ddb, scope, staffService, leaveService };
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
      const r = await svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter);
      const [, tenant, key, expr, values, condition, names] = ddb.updateItem.mock.calls[0];
      expect(tenant).toBe('t');
      expect(key).toBe('SCHOOL#sch#STAFF_ATTENDANCE#2026-11-27');
      expect(expr).toContain('version = if_not_exists(version, :zero) + :one');
      expect(values[':entries']).toEqual(entries);
      expect(values[':byName']).toBe('Kishor KC');
      expect(condition).toBeUndefined();
      expect(values[':expected']).toBeUndefined();
      expect(names).toEqual({ '#date': 'date' });
      expect(r).toEqual(expect.objectContaining({ date: '2026-11-27', entries, version: 1 }));
    });

    it('refuses while the school has it turned off, with the code clients branch on', async () => {
      const { svc, ddb } = build({ features: { staffAttendance: false } });
      const err = await svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'STAFF_ATTENDANCE_OFF' }));
      expect(err.getResponse()).not.toHaveProperty('errorCode');
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    describe("today is the tenant's today (Asia/Kathmandu)", () => {
      it('a minute before local midnight, the 27th is still the future', async () => {
        await expect(build().svc.markDay('sch', '2026-11-26', { entries }, admin, justBefore)).resolves.toBeDefined();
        await expect(build().svc.markDay('sch', '2026-11-27', { entries }, admin, justBefore)).rejects.toBeInstanceOf(BadRequestException);
      });

      it('a minute after local midnight (still the 26th in UTC), the 27th can be marked but not the 28th', async () => {
        expect(justAfter.toISOString().slice(0, 10)).toBe('2026-11-26');
        await expect(build().svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter)).resolves.toBeDefined();
        await expect(build().svc.markDay('sch', '2026-11-28', { entries }, admin, justAfter)).rejects.toBeInstanceOf(BadRequestException);
      });

      it('falls back to the archetype default, then the country default, when the setting is unset', async () => {
        await expect(build({ regional: {} }).svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter)).resolves.toBeDefined();
        await expect(build({ regional: null, tenant: { country: 'NPL' } }).svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter)).resolves.toBeDefined();
        await expect(build({ regional: null, tenant: { archetype: 'GENERIC', country: 'NPL' } }).svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter))
          .rejects.toBeInstanceOf(BadRequestException);
      });

      it('reads a regional block stored as a JSON string', async () => {
        const { svc, ddb } = build({ regional: JSON.stringify({ defaultTimezone: 'Asia/Kathmandu' }), tenant: null });
        await expect(svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter)).resolves.toBeDefined();
        expect(ddb.getItem.mock.calls.map((c) => c[2])).not.toContain('METADATA');
      });
    });

    it('refuses a malformed date and a person listed twice', async () => {
      await expect(build().svc.markDay('sch', '27-11-2026', { entries }, admin, justAfter)).rejects.toBeInstanceOf(BadRequestException);
      await expect(build().svc.markDay('sch', '2026-11-27', { entries: [entries[0], entries[0]] }, admin, justAfter)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses anyone not on the school staff, naming them', async () => {
      const { svc, ddb, staffService } = build({ staffIds: [S1] });
      const err = await svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter).catch((e) => e);
      expect(staffService.schoolStaff).toHaveBeenCalledWith('sch', admin);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'STAFF_NOT_AT_SCHOOL', staffIds: [S2] }));
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    it('with expectedVersion, writes only over that version', async () => {
      const { svc, ddb } = build();
      await svc.markDay('sch', '2026-11-27', { entries, expectedVersion: 3 }, admin, justAfter);
      const [, , , , values, condition] = ddb.updateItem.mock.calls[0];
      expect(condition).toBe('attribute_not_exists(version) OR version = :expected');
      expect(values[':expected']).toBe(3);
    });

    it('turns a stale expectedVersion into a 409 STAFF_ATTENDANCE_VERSION_CONFLICT', async () => {
      const stale = Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      const { svc } = build({ update: jest.fn().mockRejectedValue(stale) });
      const err = await svc.markDay('sch', '2026-11-27', { entries, expectedVersion: 1 }, admin, justAfter).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'STAFF_ATTENDANCE_VERSION_CONFLICT' }));
    });

    it('passes other write errors through', async () => {
      const boom = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
      const { svc } = build({ update: jest.fn().mockRejectedValue(boom) });
      await expect(svc.markDay('sch', '2026-11-27', { entries }, admin, justAfter)).rejects.toBe(boom);
    });
  });
  describe('markDay with acadStaffAttendanceLeaveCheck (#2429)', () => {
    const setFlag = (value?: string) => {
      if (value) process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { acadStaffAttendanceLeaveCheck: value } });
      else delete process.env.CORE_FLAGS_JSON;
    };
    afterEach(() => setFlag());
    const fullDay = { staffId: S1, status: 'approved', durationType: 'full_day', startDate: '2026-11-26', endDate: '2026-11-28' };
    const day = '2026-11-27';

    it('off: marks someone on approved leave present without reading leave', async () => {
      setFlag();
      const { svc, ddb, leaveService } = build({ leave: [fullDay] });
      await expect(svc.markDay('sch', day, { entries: [{ staffId: S1, status: 'present' }] }, admin, justAfter)).resolves.toBeDefined();
      expect(leaveService.listSchoolLeave).not.toHaveBeenCalled();
      expect(ddb.updateItem).toHaveBeenCalled();
    });

    it.each(['present', 'late', 'half_day'] as const)('on: refuses %s for someone on approved full-day leave, naming them', async (status) => {
      setFlag('on');
      const { svc, ddb, leaveService } = build({ leave: [fullDay] });
      const err = await svc.markDay('sch', day, { entries: [{ staffId: S1, status }, { staffId: S2, status: 'present' }] }, admin, justAfter).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'STAFF_ON_APPROVED_LEAVE', staffIds: [S1] }));
      expect(leaveService.listSchoolLeave).toHaveBeenCalledWith('sch', { from: day, to: day, status: 'approved' }, admin);
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    it('on: a leave row without durationType counts as full day', async () => {
      setFlag('on');
      const legacy: Record<string, unknown> = { ...fullDay };
      delete legacy.durationType;
      const err = await build({ leave: [legacy] }).svc.markDay('sch', day, { entries: [{ staffId: S1, status: 'present' }] }, admin, justAfter).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
    });

    it.each(['on_leave', 'absent'] as const)('on: allows %s for someone on approved leave, without reading leave', async (status) => {
      setFlag('on');
      const { svc, ddb, leaveService } = build({ leave: [fullDay] });
      await expect(svc.markDay('sch', day, { entries: [{ staffId: S1, status }] }, admin, justAfter)).resolves.toBeDefined();
      expect(leaveService.listSchoolLeave).not.toHaveBeenCalled();
      expect(ddb.updateItem).toHaveBeenCalled();
    });

    it.each(['half_day_am', 'half_day_pm', 'hours'])('on: does not refuse present for approved %s leave', async (durationType) => {
      setFlag('on');
      const { svc } = build({ leave: [{ ...fullDay, durationType }] });
      await expect(svc.markDay('sch', day, { entries: [{ staffId: S1, status: 'present' }] }, admin, justAfter)).resolves.toBeDefined();
    });

    it.each(['pending', 'rejected', 'cancelled'])('on: does not refuse present for %s leave', async (status) => {
      setFlag('on');
      const { svc } = build({ leave: [{ ...fullDay, status }] });
      await expect(svc.markDay('sch', day, { entries: [{ staffId: S1, status: 'present' }] }, admin, justAfter)).resolves.toBeDefined();
    });

    it('on: an entry unchanged from the stored day is not refused, so the day can be re-saved', async () => {
      setFlag('on');
      const stored = { schoolId: 'sch', date: day, entries: [{ staffId: S1, status: 'present' }, { staffId: S2, status: 'absent' }], version: 2 };
      const { svc, ddb, leaveService } = build({ leave: [fullDay], stored });
      await expect(svc.markDay('sch', day, { entries: [{ staffId: S1, status: 'present' }, { staffId: S2, status: 'present' }] }, admin, justAfter)).resolves.toBeDefined();
      expect(ddb.updateItem).toHaveBeenCalled();
      expect(leaveService.listSchoolLeave).toHaveBeenCalled();
    });

    it('on: a stored entry whose status changes to another at-work status is refused', async () => {
      setFlag('on');
      const stored = { schoolId: 'sch', date: day, entries: [{ staffId: S1, status: 'present' }], version: 2 };
      const err = await build({ leave: [fullDay], stored }).svc.markDay('sch', day, { entries: [{ staffId: S1, status: 'late' }] }, admin, justAfter).catch((e) => e);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'STAFF_ON_APPROVED_LEAVE', staffIds: [S1] }));
    });

    it('on: leave on another date does not affect this day', async () => {
      setFlag('on');
      const { svc } = build({ leave: [{ ...fullDay, startDate: '2026-11-20', endDate: '2026-11-26' }] });
      await expect(svc.markDay('sch', day, { entries: [{ staffId: S1, status: 'present' }] }, admin, justAfter)).resolves.toBeDefined();
    });
  });
});
