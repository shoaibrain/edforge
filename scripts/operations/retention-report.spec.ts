import { classify, cutoff, cutoffYears, parseArgs, toCsv, type Row } from './retention-report';

const opts = { asOf: '2026-12-17', deletedDays: 90, exitYears: 3 };

describe('retention report', () => {
  it('works out the cut-off days', () => {
    expect(cutoff('2026-12-17', 90)).toBe('2026-09-18');
    expect(cutoffYears('2026-12-17', 3)).toBe('2023-12-17');
  });

  it('counts rows removed before the cut-off per entity type and skips held, live and recent rows', () => {
    const rows: Row[] = [
      { entityType: 'EXAM_SCORE', isActive: false, deletedAt: '2026-01-05T00:00:00Z' },
      { entityType: 'EXAM_SCORE', isActive: false, deletedAt: '2025-11-01T00:00:00Z' },
      { entityType: 'STUDENT_DOCUMENT', isActive: false, removedAt: '2026-02-01T00:00:00Z' },
      { entityType: 'FEE_STRUCTURE', isActive: false, updatedAt: '2026-03-01T00:00:00Z' },
      { entityType: 'STUDENT_DOCUMENT', isActive: false, removedAt: '2026-02-01T00:00:00Z', legalHold: true },
      { entityType: 'EXAM_SCORE', isActive: false, deletedAt: '2026-12-01T00:00:00Z' },
      { entityType: 'EXAM_SCORE', isActive: true, deletedAt: '2025-01-01T00:00:00Z' },
      { entityType: 'EXAM_SCORE', isActive: false },
    ];
    expect(classify(rows, opts).deleted).toEqual([
      { entityType: 'EXAM_SCORE', count: 2, oldest: '2025-11-01' },
      { entityType: 'FEE_STRUCTURE', count: 1, oldest: '2026-03-01' },
      { entityType: 'STUDENT_DOCUMENT', count: 1, oldest: '2026-02-01' },
    ]);
  });

  it('lists students who left more than three years ago and still have contacts', () => {
    const rows: Row[] = [
      { entityType: 'STUDENT', studentId: 's-1', status: 'withdrawn', withdrawalDate: '2022-04-01', guardians: [{}, {}] },
      { entityType: 'STUDENT', studentId: 's-2', status: 'graduated', updatedAt: '2023-01-10T00:00:00Z', guardians: [] },
      { entityType: 'STUDENT_CONTACT', studentId: 's-2', isActive: true },
      { entityType: 'STUDENT_CONTACT', studentId: 's-2', isActive: false, updatedAt: '2026-12-01T00:00:00Z' },
      { entityType: 'STUDENT', studentId: 's-3', status: 'transferred', withdrawalDate: '2022-01-01', guardians: [] },
      { entityType: 'STUDENT', studentId: 's-4', status: 'withdrawn', withdrawalDate: '2025-06-01', guardians: [{}] },
      { entityType: 'STUDENT', studentId: 's-5', status: 'active', withdrawalDate: '2020-01-01', guardians: [{}] },
      { entityType: 'STUDENT', studentId: 's-6', status: 'withdrawn', withdrawalDate: '2020-01-01', guardians: [{}], legalHold: true },
    ];
    expect(classify(rows, opts).exited).toEqual([
      { studentId: 's-1', status: 'withdrawn', exitDate: '2022-04-01', guardianCount: 2, linkedContacts: 0 },
      { studentId: 's-2', status: 'graduated', exitDate: '2023-01-10', guardianCount: 0, linkedContacts: 1 },
    ]);
  });

  it('prints ids and counts only', () => {
    const csv = toCsv(classify([
      { entityType: 'EXAM_SCORE', isActive: false, deletedAt: '2025-11-01T00:00:00Z' },
      { entityType: 'STUDENT', studentId: 's-1', status: 'withdrawn', withdrawalDate: '2022-04-01', guardians: [{ firstName: 'Ram', phone: '9800000000' }] },
    ], opts));
    expect(csv).toEqual([
      'finding,entityType,studentId,status,date,count,guardians,linkedContacts',
      'DELETED_ROW,EXAM_SCORE,,,2025-11-01,1,,',
      'EXITED_CONTACTS,STUDENT,s-1,withdrawn,2022-04-01,1,1,0',
    ]);
    expect(csv.join('\n')).not.toMatch(/Ram|9800000000/);
  });

  it('needs table, region and tenant, refuses deletion and all-tenant runs, and checks numbers', () => {
    const base = ['--table', 't', '--region', 'r', '--tenant', 'x'];
    expect(parseArgs(base, '2026-12-17')).toEqual({ table: 't', region: 'r', tenant: 'x', deletedDays: 90, exitYears: 3, asOf: '2026-12-17' });
    expect(parseArgs([...base, '--deleted-days', '120', '--exit-years', '5', '--as-of', '2026-01-01']))
      .toEqual(expect.objectContaining({ deletedDays: 120, exitYears: 5, asOf: '2026-01-01' }));
    expect(() => parseArgs(['--table', 't', '--region', 'r'])).toThrow('--tenant');
    expect(() => parseArgs([...base, '--all-tenants'])).toThrow('per tenant');
    expect(() => parseArgs([...base, '--delete'])).toThrow('never deletes');
    expect(() => parseArgs([...base, '--deleted-days', '7'])).toThrow('at least 30');
    expect(() => parseArgs([...base, '--as-of', '17-12-2026'])).toThrow('YYYY-MM-DD');
  });
});
