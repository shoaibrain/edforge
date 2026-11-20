/**
 * CORE-5.B09 (GP-07) — the guardian DTO's link status comes from the stored
 * record: `hasPortalAccess` is true only when an account is linked, a stored
 * flag with no account is `missing`, and the linked user id is never in the
 * response. Both the single-student and the list shape parse against the
 * published contract.
 */
import { guardianListItemSchema, guardianResponseSchema } from '@aibrains/shared-types';
import { guardianLinkFields, studentEntityToDto, studentEntityToListItemDto } from './student.mapper';
import type { Guardian, Student } from '../entities/student.entity';

const guardian = (over: Partial<Guardian> = {}): Guardian => ({
  guardianId: '11111111-1111-4111-8111-111111111111', relationship: 'mother', firstName: 'Asha', lastName: 'Rai', email: 'asha@example.test',
  isPrimary: true, hasPortalAccess: false, canPickup: true, ...over,
});
const student = (g: Guardian) => ({
  studentId: 's1', tenantId: 't1', primarySchoolId: 'school-1', firstName: 'A', lastName: 'B', dateOfBirth: '2015-01-01',
  gender: 'female', currentGradeLevel: '1', status: 'active', guardians: [g], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}) as unknown as Student;

describe('guardian link status on the DTO (CORE-5.B09)', () => {
  it.each([
    ['a linked account', { userId: 'u1', hasPortalAccess: true, linkStatus: 'linked' as const }, { hasPortalAccess: true, linkStatus: 'linked' }],
    ['a new account, invited', { userId: 'u1', hasPortalAccess: true, linkStatus: 'invited' as const }, { hasPortalAccess: true, linkStatus: 'invited' }],
    ['a link written before 5.B08 (no status)', { userId: 'u1', hasPortalAccess: true }, { hasPortalAccess: true, linkStatus: 'linked' }],
    ['a refused provisioning', { linkStatus: 'failed' as const, linkFailureCode: 'HTTP_409' }, { hasPortalAccess: false, linkStatus: 'failed', linkFailureCode: 'HTTP_409' }],
    ['access asked for, no account yet', { portalIntent: true }, { hasPortalAccess: false, linkStatus: 'missing' }],
    ['the legacy flag with no account (GP-02)', { hasPortalAccess: true }, { hasPortalAccess: false, linkStatus: 'missing' }],
    ['no portal access asked for', {}, { hasPortalAccess: false }],
  ])('%s', (_name, over, expected) => {
    expect(guardianLinkFields(guardian(over))).toEqual(expected);
  });

  it('never returns the linked user id, the intent or the raw stored status in either shape', () => {
    const g = guardian({ userId: 'u-secret', hasPortalAccess: true, linkStatus: 'invited', portalIntent: true });
    for (const out of [studentEntityToDto(student(g)).guardians![0], studentEntityToListItemDto(student(g)).guardians![0]] as Record<string, unknown>[]) {
      expect(out).not.toHaveProperty('userId');
      expect(out).not.toHaveProperty('portalIntent');
      expect(JSON.stringify(out)).not.toContain('u-secret');
      expect(out).toMatchObject({ hasPortalAccess: true, linkStatus: 'invited' });
    }
  });

  it('both shapes parse against the published contract', () => {
    const g = guardian({ linkStatus: 'failed', linkFailureCode: 'NO_EMAIL' });
    expect(guardianResponseSchema.safeParse(studentEntityToDto(student(g)).guardians![0]).success).toBe(true);
    expect(guardianListItemSchema.safeParse(studentEntityToListItemDto(student(g)).guardians![0]).success).toBe(true);
  });

  it('contract snapshot: the guardian response keys', () => {
    const g = guardian({ userId: 'u1', hasPortalAccess: true, linkStatus: 'linked' });
    expect(Object.keys(studentEntityToListItemDto(student(g)).guardians![0]).sort()).toMatchInlineSnapshot(`
[
  "canPickup",
  "firstName",
  "guardianId",
  "hasPhone",
  "hasPortalAccess",
  "isEmergencyContact",
  "isPrimary",
  "lastName",
  "linkStatus",
  "relationship",
]
`);
  });
});
