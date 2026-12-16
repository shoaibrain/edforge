/**
 * #1939 — the staff import: one classifier for the dry run and the apply,
 * writes through createStaff, TenantAdmin only.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { staffImportSchema } from '@aibrains/shared-types';
import { classifyStaffRows, generatedStaffId, importStaffRole, staffImportResult } from './staff-import';
import { StaffService } from './staff.service';
import { StaffController } from './staff.controller';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const TODAY = '2026-12-17';
const row = (over: Record<string, unknown> = {}) => ({ firstName: 'Ram', lastName: 'Thapa', email: 'Ram@School.np', phone: '9801234567', role: 'Teacher', ...over });
const fixed = () => 0.5;
const sequence = (values: number[]) => () => values.shift() ?? 0;

describe('classifyStaffRows', () => {
  it('a good row is new, with defaults: teacher, hired today, an id from the initials', () => {
    const [r] = classifyStaffRows([row({ role: '' })], SCHOOL, [], TODAY, fixed);
    expect(r.outcome).toBe('new');
    expect(r.staffUniqueId).toBe('RT5500');
    expect(r.dto).toEqual({
      firstName: 'Ram', lastSurname: 'Thapa', email: 'ram@school.np', phone: '9801234567', primarySchoolId: SCHOOL,
      role: 'teacher', employmentType: 'full_time', hireDate: TODAY, staffUniqueId: 'RT5500',
    });
  });

  it('fix rows say what to fix; an empty row is skipped', () => {
    const out = classifyStaffRows([
      {}, row({ firstName: '' }), row({ lastName: '' }), row({ email: 'nope' }), row({ role: 'Wizard' }), row({ email: 'g@s.np', gender: 'x' }), row({ email: 'h@s.np', hireDate: '17/12/2026' }),
    ], SCHOOL, [], TODAY, fixed);
    expect(out.map((r) => [r.outcome, r.reasons[0]?.code, r.reasons[0]?.field])).toEqual([
      ['skip', 'empty_row', undefined], ['fix', 'first_name_required', 'firstName'], ['fix', 'last_name_required', 'lastName'],
      ['fix', 'email_invalid', 'email'], ['fix', 'role_unknown', 'role'], ['fix', 'gender_unknown', 'gender'], ['fix', 'hire_date_invalid', 'hireDate'],
    ]);
  });

  it('an email already on a staff record is skipped with that record; the same email twice in the file is a fix naming the first row', () => {
    const out = classifyStaffRows([row(), row({ email: 'sita@school.np', firstName: 'Sita' }), row({ email: 'SITA@school.np ', firstName: 'Gita' })], SCHOOL,
      [{ staffId: 'st-1', email: 'ram@school.np', staffUniqueId: 'RT1' }], TODAY, fixed);
    expect(out.map((r) => [r.outcome, r.reasons[0]?.code, r.staffId ?? r.reasons[0]?.otherRow])).toEqual([
      ['skip', 'already_here', 'st-1'], ['new', undefined, undefined], ['fix', 'repeated_in_file', 2],
    ]);
  });

  it('a staff id already used, or used by an earlier row, is a fix; generated ids avoid every id in use and in the file', () => {
    const out = classifyStaffRows([
      row({ staffUniqueId: 'T-01' }), row({ email: 'b@s.np', staffUniqueId: 't-01' }), row({ email: 'c@s.np', staffUniqueId: 'OLD' }), row({ email: 'd@s.np', staffUniqueId: 'RT5500' }), row({ email: 'e@s.np' }),
    ], SCHOOL, [{ staffId: 's', email: 'x@s.np', staffUniqueId: 'old' }], TODAY, sequence([0.5, 0.25]));
    expect(out.map((r) => [r.outcome, r.reasons[0]?.code])).toEqual([['new', undefined], ['fix', 'staff_id_taken'], ['fix', 'staff_id_taken'], ['new', undefined], ['new', undefined]]);
    expect(out[4].staffUniqueId).toBe('RT3250');
    expect(out[4].dto!.staffUniqueId).toBe(out[4].staffUniqueId);
  });

  it('reads roles and gender as sheets write them', () => {
    expect(['Head teacher', 'vice-principal', 'Accountant', 'support staff', 'IT'].map(importStaffRole)).toEqual(['principal', 'vice_principal', 'admin_staff', 'support_staff', 'it_staff']);
    const [r] = classifyStaffRows([row({ gender: 'F', title: 'Science teacher', hireDate: '2020-04-14' })], SCHOOL, [], TODAY, fixed);
    expect(r.dto).toMatchObject({ gender: 'female', title: 'Science teacher', hireDate: '2020-04-14' });
  });

  it('generatedStaffId retries until the id is free', () => {
    const rolls = [0, 0, 0.9999];
    expect(generatedStaffId('ram', 'thapa', new Set(['rt1000']), () => rolls.shift()!)).toBe('RT9999');
  });

  it('generatedStaffId widens the number when four digits keep colliding', () => {
    expect(generatedStaffId('ram', 'thapa', new Set(['rt5500']), fixed)).toBe('RT55000020');
  });
});

describe('staffImportResult', () => {
  it('counts outcomes, imports nothing on a dry run, and leaves the draft out', () => {
    const rows = classifyStaffRows([row(), {}, row({ email: 'bad' })], SCHOOL, [], TODAY, fixed);
    rows[0].staffId = 'new-1';
    expect(staffImportResult(rows, false)).toEqual({
      dryRun: false, imported: 1, counts: { new: 1, fix: 1, skip: 1 },
      rows: [
        { row: 1, outcome: 'new', reasons: [], staffId: 'new-1', staffUniqueId: 'RT5500' },
        { row: 2, outcome: 'skip', reasons: [{ code: 'empty_row', message: 'The row is empty' }] },
        { row: 3, outcome: 'fix', reasons: [{ code: 'email_invalid', field: 'email', message: 'A valid email is required' }] },
      ],
    });
    expect(staffImportResult(rows, true).imported).toBe(0);
  });
});

describe('StaffService.importStaff', () => {
  function build(existing: unknown[] = []) {
    const service = Object.create(StaffService.prototype) as any;
    service.logger = { log: jest.fn() };
    service.dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockImplementation((_c, _t, key: string) => Promise.resolve(key.startsWith('SCHOOL#') ? { isActive: true } : { regional: { defaultTimezone: 'Asia/Kathmandu' } })),
      query: jest.fn().mockResolvedValue({ items: existing, hasMore: false }),
    };
    service.createStaff = jest.fn().mockImplementation((dto) => dto.email === 'boom@s.np' ? Promise.reject(new Error('Email in use')) : Promise.resolve({ staffId: `id-${dto.email}` }));
    return service;
  }
  const ctx = { tenantId: 't', userId: 'u' } as any;

  it('a dry run writes nothing', async () => {
    const service = build();
    const out = await service.importStaff({ schoolId: SCHOOL, rows: [row()], dryRun: true }, ctx);
    expect(out.counts).toEqual({ new: 1, fix: 0, skip: 0 });
    expect(service.createStaff).not.toHaveBeenCalled();
  });

  it('writes each new row through createStaff; a failed create becomes a fix with the reason', async () => {
    const service = build([{ staffId: 'st-1', email: 'here@s.np', staffUniqueId: 'H1', entityType: 'STAFF' }]);
    const out = await service.importStaff({ schoolId: SCHOOL, rows: [row(), row({ email: 'boom@s.np' }), row({ email: 'here@s.np' })] }, ctx);
    expect(service.createStaff).toHaveBeenCalledTimes(2);
    expect(out.rows.map((r: any) => [r.outcome, r.staffId, r.reasons[0]?.code])).toEqual([
      ['new', 'id-ram@school.np', undefined], ['fix', undefined, 'create_failed'], ['skip', 'st-1', 'already_here'],
    ]);
    expect(out.imported).toBe(1);
  });

  it('refuses an unknown school', async () => {
    const service = build();
    service.dynamoDBClient.getItem = jest.fn().mockResolvedValue(undefined);
    await expect(service.importStaff({ schoolId: SCHOOL, rows: [row()] }, ctx)).rejects.toMatchObject({ response: { code: 'SCHOOL_NOT_FOUND' } });
  });
});

describe('POST /staff/import', () => {
  it('is TenantAdmin only and the body caps at 200 rows', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, StaffController.prototype.importStaff) ?? [];
    expect(guards).toContain(GlobalRoleGuard);
    expect(Reflect.getMetadata('globalRoles', StaffController.prototype.importStaff)).toEqual(['TenantAdmin']);
    expect(staffImportSchema.safeParse({ schoolId: SCHOOL, rows: [row()] }).success).toBe(true);
    expect(staffImportSchema.safeParse({ schoolId: SCHOOL, rows: Array.from({ length: 201 }, () => row()) }).success).toBe(false);
    expect(staffImportSchema.safeParse({ schoolId: SCHOOL, rows: [] }).success).toBe(false);
  });
});
