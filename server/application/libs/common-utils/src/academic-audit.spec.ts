import { academicAuditKey, academicAuditRow, auditAlreadyRecorded, auditChanges, auditPut } from './academic-audit';

const actor = { tenantId: 'tenant-1', userId: 'user-1', name: 'Asha Rai' };
const event = {
  schoolId: 'school-1',
  action: 'COURSE_DEACTIVATED',
  target: { type: 'COURSE', id: 'course-1' },
  before: { isActive: true, courseName: 'Science', credits: 1 },
  after: { isActive: false, courseName: 'Science', credits: 1 },
  reason: 'Merged into General Science',
};

describe('academic audit row (ACAD-1.B13)', () => {
  it('has the school audit shape with snapshots limited to changed fields', () => {
    const row = academicAuditRow(actor, event, new Date('2026-11-20T00:00:00.000Z'));
    expect(row).toEqual({
      tenantId: 'tenant-1',
      entityKey: academicAuditKey('school-1', row.auditId),
      entityType: 'ACADEMIC_AUDIT',
      auditId: row.auditId,
      schoolId: 'school-1',
      action: 'COURSE_DEACTIVATED',
      target: { type: 'COURSE', id: 'course-1' },
      changedBy: 'user-1',
      changedByName: 'Asha Rai',
      changedAt: '2026-11-20T00:00:00.000Z',
      changes: [{ field: 'isActive', oldValue: true, newValue: false }],
      before: { isActive: true },
      after: { isActive: false },
      reason: 'Merged into General Science',
    });
  });

  it('carries a ttl only when the event asks for one', () => {
    const now = new Date('2026-11-20T00:00:00.000Z');
    expect(academicAuditRow(actor, event, now)).not.toHaveProperty('ttl');
    expect(academicAuditRow(actor, { ...event, ttl: 1800000000 }, now).ttl).toBe(1800000000);
  });

  it('gives a retried mutation the same key, and distinct mutations distinct keys', () => {
    const first = academicAuditRow(actor, { ...event, mutationId: 'm-1' });
    const retry = academicAuditRow(actor, { ...event, mutationId: 'm-1' }, new Date(Date.now() + 5000));
    const other = academicAuditRow(actor, { ...event, mutationId: 'm-2' });
    const otherTenant = academicAuditRow({ ...actor, tenantId: 'tenant-2' }, { ...event, mutationId: 'm-1' });
    expect(retry.entityKey).toBe(first.entityKey);
    expect(other.entityKey).not.toBe(first.entityKey);
    expect(otherTenant.auditId).not.toBe(first.auditId);
    expect(academicAuditRow(actor, event).auditId).not.toBe(academicAuditRow(actor, event).auditId);
  });

  it('keeps a create or delete snapshot whole and records each field', () => {
    const row = academicAuditRow(actor, { ...event, before: undefined, after: { isActive: true, credits: 1 } });
    expect(row.after).toEqual({ isActive: true, credits: 1 });
    expect(row.before).toBeUndefined();
    expect(row.changes).toEqual([
      { field: 'credits', oldValue: null, newValue: 1 },
      { field: 'isActive', oldValue: null, newValue: true },
    ]);
  });

  it('compares nested values by content', () => {
    expect(auditChanges({ letters: [{ letter: 'A' }] }, { letters: [{ letter: 'A' }] })).toEqual([]);
    expect(auditChanges({ letters: [{ letter: 'A' }] }, { letters: [{ letter: 'A+' }] })).toHaveLength(1);
  });

  it('writes the row only where none exists', () => {
    expect(auditPut('t', { entityKey: 'k' })).toEqual({
      Put: { TableName: 't', Item: { entityKey: 'k' }, ConditionExpression: 'attribute_not_exists(entityKey)' },
    });
  });

  it('recognises a cancellation caused by an existing audit row', () => {
    const cancelled = (codes: string[]) => ({ name: 'TransactionCanceledException', CancellationReasons: codes.map(Code => ({ Code })) });
    expect(auditAlreadyRecorded(cancelled(['None', 'ConditionalCheckFailed']), 1)).toBe(true);
    expect(auditAlreadyRecorded(cancelled(['ConditionalCheckFailed', 'None']), 1)).toBe(false);
    expect(auditAlreadyRecorded({ name: 'ValidationException' }, 1)).toBe(false);
  });
});
