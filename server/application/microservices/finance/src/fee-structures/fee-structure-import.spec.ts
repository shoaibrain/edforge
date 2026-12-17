import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { checkFeeRows, importFeeType, importFrequency, importGrades } from './fee-structure-import';
import { FeeStructuresService } from './fee-structures.service';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const GRADES = ['NUR', 'LKG', 'UKG', '1', '2', '3'];
const row = (over: Record<string, unknown> = {}) => ({ name: 'Tuition', feeType: 'Tuition', amount: '1,500', frequency: 'Monthly', grades: '1, 2', ...over });

describe('fee list import: reading the cells', () => {
  it('reads fee types, frequencies and grades the way a sheet writes them', () => {
    expect(importFeeType('Exam Fee')).toBe('exam');
    expect(importFeeType('Bus')).toBe('transport');
    expect(importFeeType('canteen')).toBeUndefined();
    expect(importFrequency('Yearly')).toBe('annual');
    for (const w of ['Term', 'termly', 'Per term', 'terminal', 'each term']) expect(importFrequency(w)).toBe('term');
    expect(importFrequency('one-time')).toBe('one_time');
    expect(importFrequency('weekly')).toBeUndefined();
    expect(importGrades('Class 1; lkg, 1', GRADES)).toEqual({ grades: ['1', 'LKG'] });
    expect(importGrades('', GRADES)).toEqual({ grades: [] });
    expect(importGrades('All grades', GRADES)).toEqual({ grades: [] });
    expect(importGrades('1, 9', GRADES)).toEqual({ unknown: '9' });
    expect(importGrades('Grade 9', null)).toEqual({ grades: ['9'] });
  });
});

describe('fee list import: checking the rows', () => {
  it('marks a good row new and carries the fee to create', () => {
    const [r] = checkFeeRows([row({ optional: 'no', description: ' Monthly tuition ' })], GRADES, []);
    expect(r).toMatchObject({ outcome: 'new', reasons: [], name: 'Tuition' });
    expect(r.fee).toEqual({ name: 'Tuition', description: 'Monthly tuition', feeType: 'tuition', amount: 1500, frequency: 'monthly', gradeLevels: ['1', '2'], assignmentMode: 'grade' });
    expect(checkFeeRows([row({ name: 'Bus', feeType: 'bus', optional: 'yes', grades: '' })], GRADES, [])[0].fee).toMatchObject({ assignmentMode: 'opt_in', gradeLevels: [] });
  });

  it('asks to fix each bad cell, naming the field', () => {
    const bad = [
      [{ name: '' }, 'name_invalid'], [{ feeType: 'canteen' }, 'fee_type_invalid'], [{ amount: '0' }, 'amount_invalid'],
      [{ amount: 'abc' }, 'amount_invalid'], [{ frequency: 'weekly' }, 'frequency_invalid'], [{ grades: '1, 12' }, 'grade_unknown'],
      [{ optional: 'maybe' }, 'optional_invalid'], [{ description: 'x'.repeat(1001) }, 'description_too_long'],
    ] as const;
    for (const [over, code] of bad) {
      const [r] = checkFeeRows([row(over)], GRADES, []);
      expect(r.outcome).toBe('fix');
      expect(r.reasons[0].code).toBe(code);
      expect(r.fee).toBeUndefined();
    }
  });

  it('skips empty rows, flags a fee repeated in the file, and treats one name of two types as two fees', () => {
    const rows = checkFeeRows([row(), { name: ' ', amount: '' }, row({ name: 'TUITION ' }), row({ feeType: 'exam' })], GRADES, []);
    expect(rows.map((r) => r.outcome)).toEqual(['new', 'skip', 'fix', 'new']);
    expect(rows[2].reasons[0]).toMatchObject({ code: 'repeated_in_file', otherRow: 1 });
  });

  it('skips a fee the year already has, and leaves one with other terms to be changed on the fee', () => {
    const existing = [{ feeStructureId: 'fs-1', name: 'Tuition', feeType: 'tuition', amount: 1500, frequency: 'monthly', gradeLevels: ['2', '1'] }];
    const [same] = checkFeeRows([row()], GRADES, existing);
    expect(same).toMatchObject({ outcome: 'skip', feeStructureId: 'fs-1', reasons: [{ code: 'already_exists' }] });
    const [dearer] = checkFeeRows([row({ amount: 1600 })], GRADES, existing);
    expect(dearer).toMatchObject({ outcome: 'fix', feeStructureId: 'fs-1', reasons: [{ code: 'name_taken' }] });
  });
});

describe('FeeStructuresService.importFees', () => {
  const years = [{ yearId: 'y-26', name: '2026', startDate: '2026-04-14' }];
  function harness(over: { years?: unknown; school?: unknown; existing?: unknown[] } = {}) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'edforge-finance-test',
      putItemWithAudit: jest.fn().mockResolvedValue(undefined),
      queryGSI: jest.fn().mockResolvedValue({ items: over.existing ?? [], hasMore: false }),
    };
    const identity = {
      getAcademicYears: jest.fn().mockResolvedValue('years' in over ? over.years : years),
      getSchoolDetails: jest.fn().mockResolvedValue('school' in over ? over.school : { enabledGradeLevels: GRADES }),
      getWorkspaceSettings: jest.fn().mockResolvedValue({ regional: { defaultCurrency: 'NPR' } }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    };
    const events = { publishFeeStructureCreated: jest.fn().mockResolvedValue(undefined) };
    const service = new FeeStructuresService(ddb as any, events as any, identity as any);
    (service as any).auditLogger = { log: jest.fn() };
    return { ddb, events, service };
  }
  const dto = (over: object = {}) => ({ academicYearId: 'y-26', rows: [row(), row({ name: 'Exam', feeType: 'exam', amount: 800, frequency: 'quarterly', grades: '' }), row({ feeType: '?' })], ...over });

  it('a dry run checks every row and writes nothing', async () => {
    const h = harness();
    const res = await h.service.importFees('school-1', dto({ dryRun: true }), ctx);
    expect(h.ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(res).toMatchObject({ dryRun: true, academicYear: '2026', written: 0, counts: { new: 2, fix: 1, skip: 0 } });
  });

  it('writes each new fee for the year from its first day, with an audit row and an event, and returns its id', async () => {
    const h = harness();
    const res = await h.service.importFees('school-1', dto(), ctx);
    expect(res.written).toBe(2);
    expect(h.ddb.putItemWithAudit).toHaveBeenCalledTimes(2);
    const [, fee, audit] = h.ddb.putItemWithAudit.mock.calls[0];
    expect(fee).toMatchObject({ schoolId: 'school-1', name: 'Tuition', academicYear: '2026', academicYearId: 'y-26', amount: 1500, currency: 'NPR', effectiveFrom: '2026-04-14', gradeLevels: ['1', '2'], isActive: true });
    expect(audit).toBeDefined();
    expect(h.events.publishFeeStructureCreated).toHaveBeenCalledTimes(2);
    expect(res.rows[0].feeStructureId).toBe(fee.feeStructureId);
    expect(res.rows[2].outcome).toBe('fix');
  });

  it('a rerun of the same file writes nothing', async () => {
    const existing = [
      { feeStructureId: 'fs-1', name: 'Tuition', feeType: 'tuition', amount: 1500, frequency: 'monthly', gradeLevels: ['1', '2'], isActive: true },
      { feeStructureId: 'fs-2', name: 'Exam', feeType: 'exam', amount: 800, frequency: 'quarterly', gradeLevels: [], isActive: true },
    ];
    const h = harness({ existing });
    const res = await h.service.importFees('school-1', dto(), ctx);
    expect(h.ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(res.counts).toEqual({ new: 0, fix: 1, skip: 2 });
  });

  it('refuses a year the school does not have, and answers 503 when identity cannot be read', async () => {
    await expect(harness().service.importFees('school-1', dto({ academicYearId: 'y-other' }), ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(harness({ years: null }).service.importFees('school-1', dto(), ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(harness({ school: null }).service.importFees('school-1', dto(), ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
