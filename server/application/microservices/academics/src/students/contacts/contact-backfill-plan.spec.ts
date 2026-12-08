import { groupItems, planContactsBackfill } from './contact-backfill-plan';
import type { Guardian, Student } from '../../common/entities/student.entity';
import type { FamilyEntity, FamilyMemberEntity } from '../../common/entities/family.entity';

const T = 'tenant-1';
const NOW = '2026-12-08T00:00:00.000Z';

const guardian = (guardianId: string, over: Partial<Guardian> = {}): Guardian => ({
  guardianId, relationship: 'father', firstName: 'Ram', lastName: 'Sharma', phone: '9841000001',
  isPrimary: true, hasPortalAccess: false, canPickup: true, ...over,
});
const student = (studentId: string, guardians: Guardian[], over: Partial<Student> = {}): Student => ({
  tenantId: T, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, studentNumber: studentId,
  firstName: 'Kid', lastName: 'Sharma', dateOfBirth: '2015-01-01', gender: 'male' as Student['gender'],
  guardians, primarySchoolId: 'school-1', currentGradeLevel: '1', status: 'active' as Student['status'],
  gsi1pk: 'x', gsi1sk: 'x', createdAt: NOW, createdBy: 'u', updatedAt: NOW, updatedBy: 'u', version: 3, ...over,
});
const family = (familyId: string, over: Partial<FamilyEntity> = {}): FamilyEntity => ({
  tenantId: T, entityKey: `FAMILY#${familyId}`, entityType: 'FAMILY', familyId, schoolId: 'school-1', name: 'Sharma family',
  primaryContact: { name: 'Ram Sharma', phone: '9841000001' }, isActive: true, gsi1pk: 'x', gsi1sk: 'x',
  createdAt: NOW, createdBy: 'u', updatedAt: NOW, updatedBy: 'u', version: 2, ...over,
});
const member = (familyId: string, studentId: string): FamilyMemberEntity => ({
  tenantId: T, entityKey: `FAMILY_MEMBER#${familyId}#${studentId}`, entityType: 'FAMILY_MEMBER', familyId, studentId,
  studentName: 'Kid', addedBy: 'u', gsi2pk: studentId, gsi2sk: `FAMILY#${familyId}`,
  createdAt: NOW, createdBy: 'u', updatedAt: NOW, updatedBy: 'u', version: 1,
});

let n = 0;
const newId = () => `c-${++n}`;
beforeEach(() => { n = 0; });

describe('planContactsBackfill (#1625)', () => {
  it('merges siblings of one family with the same relationship and name, and links the payer', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1')]), student('s2', [guardian('g2')])],
      families: [family('f1')],
      members: [member('f1', 's1'), member('f1', 's2')],
      existingContactIds: new Set(),
      newId,
    });
    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0]).toMatchObject({ contactId: 'c-1', create: true, payerFamilyIds: ['f1'] });
    expect(plan.groups[0].rows).toEqual([{ studentId: 's1', guardianId: 'g1' }, { studentId: 's2', guardianId: 'g2' }]);
    expect(plan.counts).toMatchObject({ mergedInFamily: 1, contactsToCreate: 1, rowsToStamp: 2, familyPayersToLink: 1, candidateSiblingContacts: 0 });
  });

  it('never merges two differently named guardians of one family who share a household phone (joint household)', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1')]), student('s2', [guardian('g2', { firstName: 'Hari' })])],
      families: [family('f1')],
      members: [member('f1', 's1'), member('f1', 's2')],
      existingContactIds: new Set(),
      newId,
    });
    expect(plan.groups).toHaveLength(2);
    expect(plan.counts.mergedInFamily).toBe(0);
    expect(plan.candidateSiblingContacts).toEqual([]);
  });

  it('never merges same-name guardians with a different relationship', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1')]), student('s2', [guardian('g2', { relationship: 'uncle' as Guardian['relationship'] })])],
      families: [family('f1')],
      members: [member('f1', 's1'), member('f1', 's2')],
      existingContactIds: new Set(),
      newId,
    });
    expect(plan.groups).toHaveLength(2);
  });

  it('never merges ungrouped students on phone or email; reports them as candidates', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1', { email: 'Ram@x.com' })]), student('s2', [guardian('g2', { email: 'ram@x.com' })])],
      families: [],
      members: [],
      existingContactIds: new Set(),
      newId,
    });
    expect(plan.groups).toHaveLength(2);
    expect(plan.candidateSiblingContacts.map((c) => c.reason).sort()).toEqual(['email', 'phone']);
    expect(plan.candidateSiblingContacts[0].members).toEqual([{ studentId: 's1', guardianId: 'g1' }, { studentId: 's2', guardianId: 'g2' }]);
  });

  it('merges across families on a shared contactUniqueId and reuses it as the contactId', () => {
    const plan = planContactsBackfill({
      students: [
        student('s1', [guardian('g1', { contactUniqueId: 'shared-1' })]),
        student('s2', [guardian('g2', { contactUniqueId: 'shared-1', firstName: 'R.' })]),
      ],
      families: [],
      members: [],
      existingContactIds: new Set(),
      newId,
    });
    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0]).toMatchObject({ contactId: 'shared-1', create: true });
    expect(plan.counts.mergedByContactUniqueId).toBe(1);
  });

  it('a second run over stamped rows plans nothing', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1', { contactId: 'c-9' })])],
      families: [family('f1', { payerContactId: 'c-9' })],
      members: [member('f1', 's1')],
      existingContactIds: new Set(['c-9']),
      newId,
    });
    expect(plan.groups).toEqual([]);
    expect(plan.counts.alreadyLinked).toBe(1);
  });

  it('a row joins an existing contact of its group without creating one', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1', { contactId: 'c-9' })]), student('s2', [guardian('g2')])],
      families: [family('f1', { payerContactId: 'c-9' })],
      members: [member('f1', 's1'), member('f1', 's2')],
      existingContactIds: new Set(['c-9']),
      newId,
    });
    expect(plan.groups).toEqual([expect.objectContaining({ contactId: 'c-9', create: false, rows: [{ studentId: 's2', guardianId: 'g2' }], payerFamilyIds: [] })]);
  });

  it('leaves the payer unset when the typed primary contact names someone else', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1', { phone: '9800000000' })])],
      families: [family('f1', { primaryContact: { name: 'Sita Devi', phone: '9811111111' } })],
      members: [member('f1', 's1')],
      existingContactIds: new Set(),
      newId,
    });
    expect(plan.groups[0].payerFamilyIds).toEqual([]);
  });

  it('skips merged-away students and other schools', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1')], { mergedIntoStudentId: 's9' }), student('s2', [guardian('g2')], { primarySchoolId: 'school-2' })],
      families: [],
      members: [],
      existingContactIds: new Set(),
      schoolId: 'school-1',
      newId,
    });
    expect(plan.groups).toEqual([]);
  });
});

describe('groupItems (#1625)', () => {
  it('creates the contact and lookups, stamps each row under its version, and links the payer', () => {
    const s1 = student('s1', [guardian('g0', { firstName: 'Other', phone: undefined }), guardian('g1', { email: 'ram@x.com' })]);
    const plan = planContactsBackfill({ students: [s1], families: [family('f1')], members: [member('f1', 's1')], existingContactIds: new Set(), newId });
    const group = plan.groups.find((g) => g.rows[0].guardianId === 'g1')!;
    const items = groupItems('tbl', T, group, new Map([['s1', s1]]), new Map([['f1', family('f1')]]), 'system:x', NOW);
    const keys = items.map((i) => i.Put?.Item?.entityKey ?? i.Update?.Key?.entityKey);
    expect(keys).toEqual([
      `CONTACT#${group.contactId}`,
      `CONTACT_PHONE#9841000001#${group.contactId}`,
      `CONTACT_EMAIL#ram@x.com#${group.contactId}`,
      `STUDENT_CONTACT#s1#${group.contactId}`,
      'STUDENT#s1',
      'FAMILY#f1',
    ]);
    expect(items[0].Put!.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[4].Update).toMatchObject({
      UpdateExpression: expect.stringContaining('guardians[1].contactId = :cid'),
      ConditionExpression: '(attribute_not_exists(#version) OR #version = :v) AND guardians[1].guardianId = :gid_1 AND attribute_not_exists(guardians[1].contactId)',
    });
    expect(items[4].Update!.ExpressionAttributeValues).toMatchObject({ ':v': 3, ':gid_1': 'g1' });
    expect(items[5].Update).toMatchObject({ ConditionExpression: 'version = :v AND attribute_not_exists(payerContactId)' });
    expect(items[5].Update!.ExpressionAttributeValues).toMatchObject({ ':ids': [group.contactId], ':v': 2 });
  });

  it('two rows of one child naming the same contact give one association and one student update', () => {
    const s1 = student('s1', [guardian('g1', { contactUniqueId: 'shared-1' }), guardian('g2', { contactUniqueId: 'shared-1', isPrimary: false })]);
    const plan = planContactsBackfill({ students: [s1], families: [], members: [], existingContactIds: new Set(), newId });
    expect(plan.groups).toHaveLength(1);
    const items = groupItems('tbl', T, plan.groups[0], new Map([['s1', s1]]), new Map(), 'system:x', NOW);
    const keys = items.map((i) => i.Put?.Item?.entityKey ?? i.Update?.Key?.entityKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k) => k === 'STUDENT#s1')).toHaveLength(1);
    expect(keys.filter((k) => k === 'STUDENT_CONTACT#s1#shared-1')).toHaveLength(1);
    const u = items.find((i) => i.Update?.Key?.entityKey === 'STUDENT#s1')!.Update!;
    expect(u.UpdateExpression).toContain('guardians[0].contactId = :cid, guardians[1].contactId = :cid');
    expect(u.ConditionExpression).toBe('(attribute_not_exists(#version) OR #version = :v) AND guardians[0].guardianId = :gid_0 AND guardians[1].guardianId = :gid_1 AND attribute_not_exists(guardians[0].contactId) AND attribute_not_exists(guardians[1].contactId)');
  });

  it('never re-points a row already on another live Contact; reports it instead', () => {
    const plan = planContactsBackfill({
      students: [student('s1', [guardian('g1', { contactId: 'c-a' })]), student('s2', [guardian('g2', { contactId: 'c-b' })]), student('s3', [guardian('g3')])],
      families: [family('f1', { payerContactId: 'c-a' })],
      members: [member('f1', 's1'), member('f1', 's2'), member('f1', 's3')],
      existingContactIds: new Set(['c-a', 'c-b']),
      newId,
    });
    const restamped = plan.groups.flatMap((g) => g.rows.map((r) => r.guardianId));
    expect(restamped).not.toContain('g1');
    expect(restamped).not.toContain('g2');
    expect(plan.counts.linkedConflicts).toBeLessThanOrEqual(1);
  });

  it('binds each stamp to the contactId seen when planned', () => {
    const s1 = student('s1', [guardian('g1'), guardian('g2', { contactId: 'gone-1', firstName: 'Hari', relationship: 'uncle' as Guardian['relationship'] })]);
    const plan = planContactsBackfill({ students: [s1], families: [], members: [], existingContactIds: new Set(), newId });
    const items = plan.groups.flatMap((g) => groupItems('tbl', T, g, new Map([['s1', s1]]), new Map(), 'system:x', NOW));
    const conditions = items.filter((i) => i.Update?.Key?.entityKey === 'STUDENT#s1').map((i) => i.Update!.ConditionExpression);
    expect(conditions).toEqual(expect.arrayContaining([
      expect.stringContaining('attribute_not_exists(guardians[0].contactId)'),
      expect.stringContaining('guardians[1].contactId = :old_1'),
    ]));
  });
});
