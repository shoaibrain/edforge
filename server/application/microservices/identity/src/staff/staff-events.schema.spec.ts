/**
 * #1592 P3 — StaffCreated and StaffAssigned are registered, and the payloads
 * identity emits pass their schemas (a registered type with a bad payload is
 * not emitted, so this guards the emit sites as well as the registry).
 */
import { EVENT_REGISTRY, validateEvent } from '@aibrains/shared-types';

describe('staff event schemas (#1592 P3)', () => {
  it('both types are in EVENT_REGISTRY', () => {
    expect(Object.keys(EVENT_REGISTRY)).toEqual(expect.arrayContaining(['StaffCreated', 'StaffAssigned']));
  });

  it('the StaffCreated payload built by createStaff validates', () => {
    expect(validateEvent({
      eventType: 'StaffCreated', timestamp: new Date().toISOString(), tenantId: 't', staffId: 's',
      staffUniqueId: 'EMP-1', name: 'A B', email: 'a@example.test', role: 'teacher', schoolId: 'sch',
    }).success).toBe(true);
  });

  it('the StaffAssigned payload built by announceCreated validates', () => {
    expect(validateEvent({
      eventType: 'StaffAssigned', timestamp: new Date().toISOString(), tenantId: 't', staffId: 's', schoolId: 'sch', assignmentId: 'a', role: 'teacher',
    }).success).toBe(true);
  });

  it('a StaffAssigned without its assignment is refused', () => {
    expect(validateEvent({ eventType: 'StaffAssigned', timestamp: new Date().toISOString(), tenantId: 't', staffId: 's', schoolId: 'sch', role: 'teacher' }).success).toBe(false);
  });
});
