/**
 * ACAD-6.B01 (#1261.1) — guardian roles (legal, local, emergency contact)
 * and the new relationships: accepted on create, PATCH and admission,
 * stored, and returned on the student and list responses.
 */
import { admissionSchema, createStudentSchema, updateStudentSchema } from '@aibrains/shared-types';
import { createStudentDtoToEntity, studentEntityToDto, studentEntityToListItemDto, updateStudentDtoToEntity } from '../common/mappers/student.mapper';
import { unknownFields } from '../common/dto/strict-body';

const SCHOOL = '0b3c7d9e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const base = { schoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', gender: 'female' as const, currentGradeLevel: '3' };
const father = { relationship: 'father' as const, firstName: 'Hari', lastName: 'Rai', phone: '9801234567', isPrimary: true, canPickup: true, hasPortalAccess: false };
const local = { relationship: 'local_guardian' as const, firstName: 'Mina', lastName: 'Gurung', phone: '9807654321', isPrimary: false, canPickup: true, hasPortalAccess: false, isLocalGuardian: true };

function stored(guardians: unknown[]) {
  const entity = createStudentDtoToEntity({ ...base, guardians } as never);
  return { ...entity, studentId: 's1', tenantId: 't', createdAt: 'x', updatedAt: 'x' } as never;
}

describe('guardian roles (6.B01)', () => {
  it('the schemas accept the roles and the new relationships on create, PATCH and admission, with no unknown field', () => {
    const guardians = [{ ...father, isLegalGuardian: true }, { ...local, isEmergencyContact: true }, { ...local, relationship: 'elder_sibling' as const }];
    expect(createStudentSchema.safeParse({ ...base, guardians }).success).toBe(true);
    expect(updateStudentSchema.safeParse({ guardians }).success).toBe(true);
    expect(unknownFields(updateStudentSchema, { guardians })).toEqual([]);
    expect(admissionSchema.safeParse({ student: { ...base, guardians }, enrollment: { gradeLevel: '3', enrollmentType: 'new', enrollmentDate: '2026-05-01' } }).success).toBe(true);
    expect(createStudentSchema.safeParse({ ...base, guardians: [{ ...father, relationship: 'neighbour' }] }).success).toBe(false);
  });

  it('create and PATCH store the roles; an absent role stays absent', () => {
    const entity = createStudentDtoToEntity({ ...base, guardians: [{ ...father, isLegalGuardian: true }, local] } as never);
    expect(entity.guardians[0]).toMatchObject({ isLegalGuardian: true });
    expect(entity.guardians[0]).not.toHaveProperty('isEmergencyContact');
    expect(entity.guardians[1]).toMatchObject({ relationship: 'local_guardian', isLocalGuardian: true });
    const patch = updateStudentDtoToEntity({ guardians: [{ ...father, isEmergencyContact: false }] } as never);
    expect(patch.guardians![0]).toMatchObject({ isEmergencyContact: false });
  });

  it('with nobody marked, the primary guardian is the emergency contact', () => {
    const dto = studentEntityToDto(stored([father, local]));
    expect(dto.guardians!.map((g) => g.isEmergencyContact)).toEqual([true, undefined]);
  });

  it('a marked emergency contact replaces the primary', () => {
    const dto = studentEntityToDto(stored([father, { ...local, isEmergencyContact: true }]));
    expect(dto.guardians!.map((g) => g.isEmergencyContact)).toEqual([undefined, true]);
    expect(dto.guardians![1]).toMatchObject({ isLocalGuardian: true, relationship: 'local_guardian' });
  });

  it('the list item carries the roles and still no contact detail', () => {
    const item = studentEntityToListItemDto(stored([{ ...father, isLegalGuardian: true }, local]));
    expect(item.guardians![0]).toMatchObject({ isLegalGuardian: true, isEmergencyContact: true, hasPhone: true });
    expect(item.guardians![0]).not.toHaveProperty('phone');
    expect(item.guardians![1]).toMatchObject({ isLocalGuardian: true });
  });
});
