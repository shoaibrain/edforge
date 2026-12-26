import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { ForbiddenException } from '@nestjs/common';
import { DataScopeService } from '../common/services/data-scope.service';
import { readingGuardians, userRecordBlocked } from '../common/record-access';
import { familyRecipients, isOpenGuardian, isRestrictedGuardian } from '../messaging/family-recipients';
import { studentEntityToDto } from '../common/mappers/student.mapper';
import { mergeGuardians, mergeRecordAccessBlocks } from './student-merge';
import { RecordAccessService } from './record-access.service';
import type { Guardian, Student } from '../common/entities/student.entity';
import type { RequestContext } from '../common/entities';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const DAD = 'dad-user';
const MUM = 'mum-user';

const guardian = (id: string, userId: string | undefined, over: Partial<Guardian> = {}) =>
  ({ guardianId: id, ...(userId && { userId }), firstName: id, lastName: 'Rai', relationship: 'father', ...over }) as Guardian;
const child = (studentId: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, primarySchoolId: SCHOOL,
  status: 'active', version: 3, guardians: [guardian('g-dad', DAD), guardian('g-mum', MUM)], ...over,
}) as unknown as Student;
const ctx = (userId: string, role = 'TenantUser') =>
  ({ userId, tenantId: T, role, jwtToken: 'j', email: 'x@example.test', emailVerified: true }) as RequestContext;

function fakeDb(students: Student[]) {
  const rows = new Map<string, any>(students.map((s: any) => [s.entityKey, s]));
  for (const s of students) {
    for (const g of s.guardians ?? []) {
      if (g.userId) rows.set(`GUARDIAN_LINK#${g.userId}#${s.studentId}`, { userId: g.userId, studentId: s.studentId });
    }
  }
  return {
    rows,
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'table',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key) ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: [...rows.entries()].filter(([key]) => key.startsWith(prefix)).map(([entityKey, row]) => ({ entityKey, ...row })),
    })),
    queryGSI: jest.fn(async () => ({ items: students })),
  };
}

function build(students: Student[], role: string) {
  const db = fakeDb(students);
  const identity = { displayNameOf: jest.fn(async () => 'Margaret Whitfield'), getUserRole: jest.fn(async (userId: string) => ({ role: userId === DAD || userId === MUM ? 'Parent' : role })) };
  const scope = new DataScopeService(identity as never, db as never);
  const audit = {
    commit: jest.fn(async (_c: unknown, _x: unknown, items: any[]) => {
      for (const item of items) {
        if (item.Put) db.rows.set(item.Put.Item.entityKey, item.Put.Item);
        if (item.Update) {
          const row = db.rows.get(item.Update.Key.entityKey);
          row.recordAccessBlocks = item.Update.ExpressionAttributeValues[':blocks'];
          row.version += 1;
        }
      }
      return 'committed';
    }),
  };
  return { db, scope, audit, service: new RecordAccessService(db as never, scope, audit as never, identity as never) };
}

describe('closing a child\'s record to one adult', () => {
  const close = { blocked: true, reason: 'Court order on file' };

  it('closes that child to that adult only, at once, and reopens it', async () => {
    const { service, scope } = build([child('s1'), child('s2')], 'Principal');
    const seen = async (userId: string) => (await scope.resolveScope(userId, SCHOOL, ctx(userId))).studentIds;
    await expect(seen(DAD)).resolves.toEqual(['s1', 's2']);

    await service.set(SCHOOL, 's1', 'g-dad', close, ctx('head'));
    await expect(seen(DAD)).resolves.toEqual(['s2']);
    await expect(seen(MUM)).resolves.toEqual(['s1', 's2']);
    await expect(scope.resolveLinkedScope(DAD, SCHOOL, ctx(DAD))).resolves.toMatchObject({ studentIds: ['s2'] });

    const view = await service.set(SCHOOL, 's1', 'g-dad', { blocked: false, reason: 'Order lifted' }, ctx('head'));
    await expect(seen(DAD)).resolves.toEqual(['s1', 's2']);
    expect(view.blockedGuardianIds).toEqual([]);
    expect(view.history[0]).toMatchObject({ changedByName: 'Margaret Whitfield', changedByRole: 'Principal', guardianName: 'g-dad Rai' });
    expect(view.history.map((h) => [h.blocked, h.reason, h.changedBy])).toEqual([[false, 'Order lifted', 'head'], [true, 'Court order on file', 'head']]);
  });

  it('records each change once and leaves "No contact" alone', async () => {
    const student = child('s1');
    const { service, audit } = build([student], 'Principal');
    await service.set(SCHOOL, 's1', 'g-dad', close, ctx('head'));
    await service.set(SCHOOL, 's1', 'g-dad', close, ctx('head'));
    expect(audit.commit).toHaveBeenCalledTimes(1);
    expect(student.guardians![0].contactRestricted).toBeUndefined();
  });

  it.each(['VicePrincipal', 'Staff', 'Teacher', 'Accountant', 'Parent'])('refuses %s', async (role) => {
    const { service, audit } = build([child('s1')], role);
    await expect(service.set(SCHOOL, 's1', 'g-dad', close, ctx('other'))).rejects.toThrow(ForbiddenException);
    await expect(service.view(SCHOOL, 's1', ctx('other'))).rejects.toThrow(ForbiddenException);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('lets an organization admin decide, and not for another school\'s student', async () => {
    const { service } = build([child('s1')], 'Staff');
    await expect(service.set(SCHOOL, 's1', 'g-dad', close, ctx('admin', 'TenantAdmin'))).resolves.toMatchObject({ blockedGuardianIds: ['g-dad'] });
    await expect(service.view('school-2', 's1', ctx('admin', 'TenantAdmin'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
  });

  it('stops messages about the child, and never appears in the student response', () => {
    const student = child('s1', { recordAccessBlocks: [{ guardianId: 'g-dad', userId: DAD }] });
    expect(familyRecipients([student])).toEqual([`guardian:${MUM}`]);
    expect(isOpenGuardian(student, DAD)).toBe(false);
    expect(isRestrictedGuardian(student, DAD)).toBe(true);
    expect(isOpenGuardian(student, MUM)).toBe(true);
    expect(JSON.stringify(studentEntityToDto(student))).not.toContain('recordAccess');
  });

  it('holds when the adult is removed and added again', () => {
    const blocks = [{ guardianId: 'g-dad', userId: DAD, email: 'dad@example.test' }];
    const readded = { recordAccessBlocks: blocks, guardians: [guardian('g-new', undefined, { email: ' Dad@Example.test ' }), guardian('g-mum', MUM)] };
    expect(readingGuardians(readded).map((g) => g.guardianId)).toEqual(['g-mum']);
    expect(userRecordBlocked({ recordAccessBlocks: blocks, guardians: [] }, DAD)).toBe(true);
  });

  it('holds through a merge of two records of the child', () => {
    const survivor = child('s1', { guardians: [guardian('g-kept', DAD, { phone: '+15550100' })] });
    const duplicate = child('s2', {
      guardians: [guardian('g-old', undefined, { firstName: 'g-kept', phone: '+15550100' })],
      recordAccessBlocks: [{ guardianId: 'g-old' }],
    });
    const { guardians } = mergeGuardians(survivor.guardians, duplicate.guardians);
    const recordAccessBlocks = mergeRecordAccessBlocks(survivor, duplicate, guardians);
    expect(readingGuardians({ recordAccessBlocks, guardians })).toEqual([]);
  });
});

/**
 * A family read or send that picks a guardian from the raw list skips the
 * rule. A new one goes through `readingGuardians` or `userRecordBlocked`.
 */
describe('every family read of a student\'s guardians', () => {
  const root = join(__dirname, '..');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts') ? [path] : [];
  });
  const picksReader = /guardians(\?\.|\.)(some|find|filter)\([^\n]*userId ===|for \(const g of [\w?.]*guardians/;
  /** Reads for the school's own staff, or writes to the guardian list. collectors.service reads only after the scope check. */
  const STAFF_OR_WRITE = new Set([
    'collectors/collectors.service.ts',
    'common/record-access.ts',
    'messaging/contact-block.ts',
    'students/contacts/contacts.service.ts',
    'students/guardian-directory.ts',
    'students/guardian-link-transaction.ts',
    'students/student-merge.service.ts',
    'students/students.service.ts',
  ]);

  it('starts from the list that leaves out closed adults', () => {
    const offenders = files(root)
      .map((path) => [relative(root, path), readFileSync(path, 'utf8')] as const)
      .filter(([name, source]) => !STAFF_OR_WRITE.has(name) && picksReader.test(source) && !/record-access'/.test(source))
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });
});
