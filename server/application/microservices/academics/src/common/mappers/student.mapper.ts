/**
 * Student Mappers
 * 
 * Translates between DynamoDB entity fields and DTO fields.
 * Key mappings:
 * - Entity: email, phone, phoneType, address, mailingAddress, useMailingAddress
 *   are direct fields
 * - DTO: expects contactInfo object with nested fields
 * - Entity: emergencyContacts (array); emergencyContact (singular) is the
 *   deprecated pre-migration shape, read-only
 * - Entity: primarySchoolId
 * - DTO: schoolId
 */

import { Student, Guardian as EntityGuardian, EmergencyContact as EntityEmergencyContact, MedicalInfo as EntityMedicalInfo, Address as EntityAddress } from '../entities/student.entity';
import {
  CreateStudentDto,
  UpdateStudentDto,
  StudentResponseDto,
  StudentListItemDto,
  StudentListItemLimitedDto,
  StudentProfileResponseDto,
  GuardianDto,
  GuardianListItemDto,
  GuardianResponseDto,
  GuardianLinkStatus,
  EmergencyContactDto,
  MedicalInfoDto,
  StudentContactInfoDto,
  STUDENT_SENSITIVE_LIST_FIELDS,
} from '@aibrains/shared-types';
import { v4 as uuid } from 'uuid';
import { sanitizeField, sanitizeStringArray } from '../utils/sanitize';

// ============================================
// Entity to DTO Mappers
// ============================================

/**
 * Convert Student entity to StudentResponseDto
 */
export function studentEntityToDto(entity: Student): StudentResponseDto {
  return {
    studentId: entity.studentId,
    schoolId: entity.primarySchoolId,  // primarySchoolId -> schoolId
    tenantId: entity.tenantId,
    version: entity.version,
    firstName: entity.firstName,
    lastName: entity.lastName,
    middleName: entity.middleName,
    preferredName: entity.preferredName,
    suffix: entity.suffix,
    fullName: buildFullName(entity),
    dateOfBirth: entity.dateOfBirth,
    gender: entity.gender,
    studentNumber: entity.studentNumber,
    stateStudentId: entity.stateStudentId,
    emisStudentId: entity.emisStudentId,
    currentGradeLevel: entity.currentGradeLevel,
    status: entity.status,
    // Map direct fields to contactInfo object
    contactInfo: {
      email: entity.email,
      phone: entity.phone,
      phoneType: entity.phoneType,
      address: entity.address,
      mailingAddress: entity.mailingAddress,
      useMailingAddress: entity.useMailingAddress,
    },
    // Map entity guardians to DTO format
    guardians: entity.guardians?.map((g) => mapGuardianEntityToDto(g, entity.guardians!)),
    // Rows written before the array landed carry only the singular attribute.
    emergencyContacts: mapEmergencyContactsEntityToDto(entity),
    medicalInfo: entity.medicalInfo ? mapMedicalInfoEntityToDto(entity.medicalInfo) : undefined,
    ...(entity.healthDetailsUpdatedAt && {
      healthDetailsUpdated: { at: entity.healthDetailsUpdatedAt, ...(entity.healthDetailsUpdatedByName && { byName: entity.healthDetailsUpdatedByName }) },
    }),
    specialPrograms: entity.specialPrograms,
    accommodations: entity.accommodations,
    ethnicity: entity.ethnicity,
    primaryLanguage: entity.primaryLanguage,
    homeLanguage: entity.homeLanguage,
    countryOfBirth: entity.countryOfBirth,
    enrollmentDate: entity.enrollmentDate,
    previousSchool: entity.previousSchool,
    residency: entity.residency,
    transportRouteId: entity.transportRouteId,
    fatherName: entity.fatherName,
    motherName: entity.motherName,
    hasLogin: !!entity.portalUserId,
    ...(entity.mergedIntoStudentId && { mergedIntoStudentId: entity.mergedIntoStudentId }),
    ...(entity.isTestRecord && { isTestRecord: true }),
    notes: entity.notes,
    // ── Sprint 3 Ed-Fi descriptor fields ──
    // Set via PATCH /academics/students/:id/descriptors and surfaced by the
    // frontend Demographics tab (S3.6). Missing these from the mapper meant
    // the data landed in DDB correctly but every response body stripped them.
    sexDescriptor: entity.sexDescriptor,
    languageDescriptor: entity.languageDescriptor,
    motherTongueDescriptor: entity.motherTongueDescriptor,
    disabilities: entity.disabilities,
    ethnicityDescriptor: entity.ethnicityDescriptor,
    isTransferred: entity.isTransferred,
    belowPovertyLine: entity.belowPovertyLine,
    scholarshipCategory: entity.scholarshipCategory,
    scholarshipAmountNpr: entity.scholarshipAmountNpr,
    hasEcedExperience: entity.hasEcedExperience,
    createdAt: entity.createdAt!,
    updatedAt: entity.updatedAt!,
    createdBy: entity.createdBy,
    updatedBy: entity.updatedBy,
  };
}

/**
 * Convert Student entity to StudentListItemDto (D-1 — PII minimization).
 *
 * studentEntityToDto without emergency contacts and family names, and with
 * guardians mapped to the slim, PII-free list shape. The full-guardian mapping computed by the spread is
 * immediately overridden, so guardian email/phone/address never reach the
 * returned object (and thus never the wire). The single-student GET still uses
 * studentEntityToDto (full detail).
 */
export function studentEntityToListItemDto(entity: Student): StudentListItemDto {
  const { emergencyContacts: _e, fatherName: _f, motherName: _m, ...record } = studentEntityToDto(entity);
  return {
    ...record,
    guardians: entity.guardians?.map((g) => mapGuardianEntityToListItem(g, entity.guardians!)),
  };
}

/** Roles whose student list leaves out medical, disability, programme and notes fields (POL-13, CORE-2.B03). */
const LIMITED_LIST_ROLES = new Set(['Teacher']);

/**
 * The list item a caller with this scope role receives. A Teacher gets
 * `StudentListItemLimitedDto` — the list item without the POL-13 fields; the
 * profile, behind its own permission, still carries them.
 */
export function studentListItemForRole(entity: Student, role: string | undefined): StudentListItemDto | StudentListItemLimitedDto {
  const item = studentEntityToListItemDto(entity);
  if (!role || !LIMITED_LIST_ROLES.has(role)) return item;
  const limited: Record<string, unknown> = { ...item };
  for (const field of STUDENT_SENSITIVE_LIST_FIELDS) delete limited[field];
  return limited as StudentListItemLimitedDto;
}

/**
 * Convert Student entity to StudentProfileResponseDto (extended)
 */
export function studentEntityToProfileDto(
  entity: Student,
  currentEnrollment?: {
    enrollmentId: string;
    academicYearId: string;
    academicYearName?: string;
    gradeLevel: string;
    enrollmentDate: string;
    status: string;
  },
  enrollmentHistory?: Array<{
    enrollmentId: string;
    academicYearId: string;
    academicYearName?: string;
    gradeLevel: string;
    schoolId: string;
    schoolName?: string;
    enrollmentDate: string;
    withdrawalDate?: string;
    status: string;
  }>,
  attendanceSummary?: {
    totalDays: number;
    present: number;
    absent: number;
    late: number;
    excused: number;
    attendanceRate: number | null;
  },
  classrooms?: Array<{
    classroomId: string;
    name: string;
    subject?: string;
    teacherName?: string;
  }>
): StudentProfileResponseDto {
  const baseDto = studentEntityToDto(entity);
  
  return {
    ...baseDto,
    currentEnrollment,
    enrollmentHistory,
    attendanceSummary,
    classrooms,
  };
}

// ============================================
// DTO to Entity Mappers
// ============================================

/**
 * Convert CreateStudentDto to entity fields
 */
export function createStudentDtoToEntity(dto: CreateStudentDto): Partial<Student> {
  return {
    firstName: sanitizeField(dto.firstName)!,
    lastName: sanitizeField(dto.lastName)!,
    middleName: sanitizeField(dto.middleName),
    preferredName: sanitizeField(dto.preferredName),
    suffix: sanitizeField(dto.suffix),
    dateOfBirth: dto.dateOfBirth,
    gender: dto.gender,
    studentNumber: dto.studentNumber || '',
    emisStudentId: sanitizeField(dto.emisStudentId),
    stateStudentId: sanitizeField(dto.stateStudentId),
    primarySchoolId: dto.schoolId,  // schoolId -> primarySchoolId
    currentGradeLevel: dto.currentGradeLevel,
    status: 'active',
    enrollmentDate: dto.enrollmentDate,
    previousSchool: sanitizeField(dto.previousSchool),
    residency: dto.residency,
    transportRouteId: sanitizeField(dto.transportRouteId),
    fatherName: sanitizeField(dto.fatherName),
    motherName: sanitizeField(dto.motherName),
    // Extract from contactInfo object
    email: sanitizeField(dto.contactInfo?.email),
    phone: dto.contactInfo?.phone,
    phoneType: dto.contactInfo?.phoneType,
    address: dto.contactInfo?.address ? mapAddressDtoToEntity(dto.contactInfo.address) : undefined,
    mailingAddress: dto.contactInfo?.mailingAddress ? mapAddressDtoToEntity(dto.contactInfo.mailingAddress) : undefined,
    useMailingAddress: dto.contactInfo?.useMailingAddress,
    // Map DTO guardians to entity format
    guardians: dto.guardians?.map(mapGuardianDtoToEntity) || [],
    emergencyContacts: dto.emergencyContacts?.map(mapEmergencyContactDtoToEntity),
    medicalInfo: dto.medicalInfo ? mapMedicalInfoDtoToEntity(dto.medicalInfo) : undefined,
    specialPrograms: dto.specialPrograms,
    accommodations: dto.accommodations,
    ethnicity: sanitizeField(dto.ethnicity),
    primaryLanguage: sanitizeField(dto.primaryLanguage),
    homeLanguage: sanitizeField(dto.homeLanguage),
    countryOfBirth: sanitizeField(dto.countryOfBirth),
    notes: sanitizeField(dto.notes),
    // ── Sprint D0a.4 (D0a.2 followup) — Ed-Fi descriptor pass-through ──
    //
    // These fields are populated by the IEMIS transformer (Sprint D0a.2,
    // PR #132) on the incoming CreateStudentDto. Without pass-through here,
    // they were silently dropped on the way to DDB — confirmed via the
    // 2026-05-19 dev-pabson-primary dress rehearsal where all 4 descriptor
    // fields came back null on the GET response.
    //
    // The S3.7 PATCH /students/:id/descriptors path uses a separate code
    // path and writes these fields fine. The CREATE path was the gap.
    // Same shape that the response mapper at studentEntityToDto:73-84
    // already projects on the way out.
    sexDescriptor: dto.sexDescriptor,
    languageDescriptor: dto.languageDescriptor,
    motherTongueDescriptor: dto.motherTongueDescriptor,
    disabilities: dto.disabilities,
    ethnicityDescriptor: dto.ethnicityDescriptor,
    isTransferred: dto.isTransferred,
    belowPovertyLine: dto.belowPovertyLine,
    scholarshipCategory: dto.scholarshipCategory,
    scholarshipAmountNpr: dto.scholarshipAmountNpr,
    hasEcedExperience: dto.hasEcedExperience,
  };
}

/**
 * Convert UpdateStudentDto to entity fields
 */
export function updateStudentDtoToEntity(dto: UpdateStudentDto): Partial<Student> {
  const updates: Partial<Student> = {};
  
  if (dto.firstName !== undefined) updates.firstName = dto.firstName;
  if (dto.lastName !== undefined) updates.lastName = dto.lastName;
  if (dto.middleName !== undefined) updates.middleName = dto.middleName;
  if (dto.preferredName !== undefined) updates.preferredName = dto.preferredName;
  if (dto.suffix !== undefined) updates.suffix = sanitizeField(dto.suffix);
  if (dto.dateOfBirth !== undefined) updates.dateOfBirth = dto.dateOfBirth;
  if (dto.gender !== undefined) updates.gender = dto.gender;
  if (dto.studentNumber !== undefined) updates.studentNumber = dto.studentNumber;
  if (dto.stateStudentId !== undefined) updates.stateStudentId = sanitizeField(dto.stateStudentId);
  if (dto.currentGradeLevel !== undefined) updates.currentGradeLevel = dto.currentGradeLevel;

  // Extract from contactInfo object
  if (dto.contactInfo) {
    if (dto.contactInfo.email !== undefined) updates.email = dto.contactInfo.email;
    if (dto.contactInfo.phone !== undefined) updates.phone = dto.contactInfo.phone;
    if (dto.contactInfo.phoneType !== undefined) updates.phoneType = dto.contactInfo.phoneType;
    if (dto.contactInfo.address !== undefined) {
      updates.address = mapAddressDtoToEntity(dto.contactInfo.address);
    }
    if (dto.contactInfo.mailingAddress !== undefined) {
      updates.mailingAddress = mapAddressDtoToEntity(dto.contactInfo.mailingAddress);
    }
    if (dto.contactInfo.useMailingAddress !== undefined) {
      updates.useMailingAddress = dto.contactInfo.useMailingAddress;
    }
  }

  if (dto.guardians !== undefined) {
    updates.guardians = dto.guardians.map(mapGuardianDtoToEntity);
  }

  if (dto.emergencyContacts !== undefined) {
    updates.emergencyContacts = dto.emergencyContacts.map(mapEmergencyContactDtoToEntity);
  }

  if (dto.medicalInfo !== undefined) {
    updates.medicalInfo = mapMedicalInfoDtoToEntity(dto.medicalInfo);
  }

  if (dto.specialPrograms !== undefined) updates.specialPrograms = dto.specialPrograms;
  if (dto.accommodations !== undefined) updates.accommodations = dto.accommodations;

  if (dto.ethnicity !== undefined) updates.ethnicity = sanitizeField(dto.ethnicity);
  if (dto.primaryLanguage !== undefined) updates.primaryLanguage = sanitizeField(dto.primaryLanguage);
  if (dto.homeLanguage !== undefined) updates.homeLanguage = sanitizeField(dto.homeLanguage);
  if (dto.countryOfBirth !== undefined) updates.countryOfBirth = sanitizeField(dto.countryOfBirth);

  if (dto.enrollmentDate !== undefined) updates.enrollmentDate = dto.enrollmentDate;
  if (dto.previousSchool !== undefined) updates.previousSchool = sanitizeField(dto.previousSchool);
  if (dto.residency !== undefined) updates.residency = dto.residency;
  if (dto.transportRouteId !== undefined) updates.transportRouteId = sanitizeField(dto.transportRouteId);
  if (dto.fatherName !== undefined) updates.fatherName = sanitizeField(dto.fatherName);
  if (dto.motherName !== undefined) updates.motherName = sanitizeField(dto.motherName);
  if (dto.notes !== undefined) updates.notes = sanitizeField(dto.notes);

  // scholarshipAmountNpr + hasEcedExperience are the two CEHRD Flash fields the
  // dedicated descriptor endpoint does NOT carry: they are declared in
  // `studentDescriptorPatchSchema` but absent from the `descriptorKeys`
  // allow-list in `students.service.ts`, so this is their only working PATCH
  // path. The other eight Sprint-3 descriptors are deliberately NOT handled
  // here — see the comment below.
  if (dto.scholarshipAmountNpr !== undefined) updates.scholarshipAmountNpr = dto.scholarshipAmountNpr;
  if (dto.hasEcedExperience !== undefined) updates.hasEcedExperience = dto.hasEcedExperience;

  // NOT mapped, on purpose: sexDescriptor, languageDescriptor,
  // motherTongueDescriptor, disabilities, ethnicityDescriptor, isTransferred,
  // belowPovertyLine, scholarshipCategory. `updateStudentSchema` declares them
  // because it derives from `createStudentSchema.partial()`, but S3.7 routes
  // every descriptor edit through `PATCH /students/:id/descriptors` so the
  // `student.descriptor.edited` IEMIS audit event always fires. Persisting
  // them here would create a second, unaudited write path for Flash I/II
  // demographic data. The contract should stop declaring them on update —
  // that is a `@aibrains/shared-types` change, tracked separately.

  // #480 — the IEMIS student ID is issued by CEHRD *after* Flash I, so
  // recording it later is the normal lifecycle, not a remediation path. This
  // allow-list previously omitted it, so a PATCH carrying the field returned
  // 200 and changed nothing.
  //
  // `updateStudent` must enforce write-once, tenant uniqueness and the GSI7
  // sparse-index keys before this value is persisted. Passing it through here
  // without those is precisely the defect #480 describes.
  if (dto.emisStudentId !== undefined) updates.emisStudentId = sanitizeField(dto.emisStudentId);

  return updates;
}

// ============================================
// Sub-entity Mappers
// ============================================

/**
 * CORE-5.B09 (GP-07) — the guardian's portal link as the response states it,
 * from the stored record, never from the client's request: `linked` or
 * `invited` when an account is linked; `failed` with its code when
 * provisioning was refused; `missing` when access was asked for (or the
 * legacy flag says so) but no account is linked; absent when no portal
 * access was ever asked for. `hasPortalAccess` is true exactly when an
 * account is linked. The linked user id itself is never returned.
 */
export function guardianLinkFields(entity: EntityGuardian): Pick<GuardianResponseDto, 'hasPortalAccess' | 'linkStatus' | 'linkFailureCode'> {
  if (entity.userId) {
    const linkStatus: GuardianLinkStatus = entity.linkStatus === 'invited' ? 'invited' : 'linked';
    return { hasPortalAccess: true, linkStatus };
  }
  if (entity.linkStatus === 'failed') {
    return { hasPortalAccess: false, linkStatus: 'failed', ...(entity.linkFailureCode && { linkFailureCode: entity.linkFailureCode }) };
  }
  if (entity.portalIntent || entity.hasPortalAccess) return { hasPortalAccess: false, linkStatus: 'missing' };
  return { hasPortalAccess: false };
}

/**
 * ACAD-6.B01 (#1261.1) — the guardian's roles as responses carry them. The
 * emergency contact is whoever is marked; with nobody marked, the primary.
 */
function guardianRoleFields(entity: EntityGuardian, all: EntityGuardian[]): Pick<GuardianResponseDto, 'isLegalGuardian' | 'isLocalGuardian' | 'isEmergencyContact'> {
  const emergency = all.some((g) => g.isEmergencyContact) ? !!entity.isEmergencyContact : !!entity.isPrimary;
  return {
    ...(entity.isLegalGuardian && { isLegalGuardian: true }),
    ...(entity.isLocalGuardian && { isLocalGuardian: true }),
    ...(emergency && { isEmergencyContact: true }),
  };
}

function mapGuardianEntityToDto(entity: EntityGuardian, all: EntityGuardian[]): GuardianResponseDto {
  return {
    guardianId: entity.guardianId,
    relationship: entity.relationship,
    firstName: entity.firstName,
    lastName: entity.lastName,
    email: entity.email,
    phone: entity.phone,
    phoneType: entity.phoneType,
    alternatePhone: entity.alternatePhone,
    isPrimary: entity.isPrimary,
    canPickup: entity.canPickup,
    address: entity.address,
    employer: entity.employer,
    occupation: entity.occupation,
    ...(entity.contactRestricted && { contactRestricted: true }),
    ...guardianRoleFields(entity, all),
    ...(entity.contactUniqueId && { contactUniqueId: entity.contactUniqueId }),
    ...(entity.contactId && { contactId: entity.contactId }),
    ...guardianLinkFields(entity),
  };
}

/**
 * CORE-11.B07 (POL-12) — the student as a portal reader (a guardian or the
 * student) receives it. The school's own record-keeping is left out (operator
 * notes, programmes, the poverty flag, notes on a disability). A guardian
 * marked `contactRestricted` keeps their name and relationship but loses their
 * contact details and workplace, here and as an emergency contact, unless the
 * reader is that guardian. `StudentsService.withMarkElsewhere` does the same
 * for staff who do not keep the record.
 */
const STAFF_ONLY_FIELDS = ['notes', 'specialPrograms', 'belowPovertyLine'] as const;
export const RESTRICTED_CONTACT_FIELDS = ['email', 'phone', 'phoneType', 'alternatePhone', 'address', 'employer', 'occupation'] as const;

const digits = (phone: string | undefined): string => (phone ?? '').replace(/\D/g, '');
const words = (name: string | undefined): string => (name ?? '').toLowerCase().split(/\s+/).filter(Boolean).sort().join(' ');
/** One number written with or without a country code or a leading zero: the same last 8 digits, or the same digits when shorter. */
const sameNumber = (a: string, b: string): boolean => (a.length < 8 || b.length < 8 ? a === b : a.slice(-8) === b.slice(-8));

/** The reader is the student, not a guardian: by the record's own login, or by a student-level role. */
export function isOwnRecordReader(entity: Student, readerUserId: string, readerRole?: string): boolean {
  return (readerRole === 'Student' || (!!entity.portalUserId && entity.portalUserId === readerUserId))
    && !(entity.guardians ?? []).some((g) => g.userId === readerUserId);
}

export function forPortalReader<T extends StudentResponseDto | StudentListItemDto>(dto: T, entity: Student, readerUserId: string, readerRole?: string): T {
  const out = { ...dto } as Record<string, any>;
  for (const field of STAFF_ONLY_FIELDS) delete out[field];
  if (out.disabilities) out.disabilities = out.disabilities.map(({ notes: _, ...d }: { notes?: string }) => d);

  const ownRecord = isOwnRecordReader(entity, readerUserId, readerRole);
  const hidden = (entity.guardians ?? []).map((g) => ownRecord || (!!g.contactRestricted && g.userId !== readerUserId));
  const view = withoutContactDetails(out as T, entity, hidden) as Record<string, any>;
  // Emergency contacts are usually the guardians again, under whatever name was typed.
  if (ownRecord) {
    delete view.emergencyContacts;
    view.guardians &&= view.guardians.map(({ contactId: _, ...g }: { contactId?: string }) => g);
  }
  return view as T;
}

/**
 * The record with the guardians at `hidden` (by position) left with name and
 * relationship only, and without the emergency contacts that are them: the same
 * name, one of their numbers, or a number `blocked` names.
 */
export function withoutContactDetails<T extends object>(
  dto: T,
  entity: Pick<Student, 'guardians'>,
  hidden: boolean[],
  blocked: (phone: string | undefined) => boolean = () => false,
): T {
  const out = { ...dto } as Record<string, any>;
  out.guardians &&= out.guardians.map((g: Record<string, unknown>, i: number) => {
    if (!hidden[i]) return g;
    const masked = { ...g };
    for (const field of RESTRICTED_CONTACT_FIELDS) delete masked[field];
    if ('hasPhone' in masked) masked.hasPhone = false;
    return masked;
  });
  const restricted = (entity.guardians ?? []).filter((_, i) => hidden[i]);
  const numbers = restricted.flatMap((g) => [digits(g.phone), digits(g.alternatePhone)]).filter(Boolean);
  const names = new Set(restricted.map((g) => words(`${g.firstName} ${g.lastName}`)));
  out.emergencyContacts &&= out.emergencyContacts.filter(
    (c: { name?: string; phone?: string; alternatePhone?: string }) =>
      !names.has(words(c.name))
      && !blocked(c.phone) && !blocked(c.alternatePhone)
      && ![digits(c.phone), digits(c.alternatePhone)].some((d) => d && numbers.some((n) => sameNumber(n, d))),
  );
  return out as T;
}

/**
 * A staff reader's copy of one student record, cut to the approved student
 * record by role. Demographics are for leaders, the counselor and the family.
 * A reader who sees guardians' contacts masked on lists (a Teacher) keeps the
 * numbers to call and the home address, and gets no email, no other contact
 * details and no notes on the family's money.
 */
const DEMOGRAPHICS_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Counselor']);
const DEMOGRAPHIC_FIELDS = [
  'ethnicity', 'ethnicityDescriptor', 'primaryLanguage', 'homeLanguage', 'languageDescriptor',
  'motherTongueDescriptor', 'countryOfBirth', 'belowPovertyLine',
] as const;
const UNDRAWN_GUARDIAN_FIELDS = ['email', 'alternatePhone', 'address', 'employer', 'occupation'] as const;

/** The top-level keys `forStaffReader` takes from this reader's copy. */
export function staffWithheldFields(reader: { role: string | undefined; fullContact: boolean }): string[] {
  return [
    ...(DEMOGRAPHICS_ROLES.has(reader.role ?? '') ? [] : DEMOGRAPHIC_FIELDS),
    ...(reader.fullContact ? [] : ['scholarshipCategory', 'scholarshipAmountNpr']),
  ];
}

export function forStaffReader<T extends StudentResponseDto>(dto: T, reader: { role: string | undefined; fullContact: boolean }): T {
  const out = { ...dto } as Record<string, any>;
  if (!DEMOGRAPHICS_ROLES.has(reader.role ?? '')) {
    for (const field of DEMOGRAPHIC_FIELDS) delete out[field];
  }
  if (reader.fullContact) return out as T;

  delete out.scholarshipCategory;
  delete out.scholarshipAmountNpr;
  if (out.contactInfo) {
    const { address } = out.contactInfo;
    out.contactInfo = { address };
  }
  out.guardians = out.guardians?.map((g: Record<string, unknown>) => {
    const cut = { ...g };
    for (const field of UNDRAWN_GUARDIAN_FIELDS) delete cut[field];
    return cut;
  });
  return out as T;
}

export function studentResponseForPortal(entity: Student, readerUserId: string): StudentResponseDto {
  return forPortalReader(studentEntityToDto(entity), entity, readerUserId);
}

/**
 * Slim guardian for list payloads — summary fields only, no PII (D-1).
 */
function mapGuardianEntityToListItem(entity: EntityGuardian, all: EntityGuardian[]): GuardianListItemDto {
  return {
    guardianId: entity.guardianId,
    relationship: entity.relationship,
    firstName: entity.firstName,
    lastName: entity.lastName,
    isPrimary: entity.isPrimary,
    canPickup: entity.canPickup,
    hasPhone: hasPhoneNumber(entity.phone) || hasPhoneNumber(entity.alternatePhone),
    ...guardianRoleFields(entity, all),
    ...(entity.contactUniqueId && { contactUniqueId: entity.contactUniqueId }),
    ...(entity.contactId && { contactId: entity.contactId }),
    ...guardianLinkFields(entity),
  };
}

/** ACAD-5.B02 — at least 7 digits, the guardian directory's phone rule. */
function hasPhoneNumber(phone: string | undefined): boolean {
  return (phone?.replace(/\D/g, '').length ?? 0) >= 7;
}

function mapGuardianDtoToEntity(dto: GuardianDto): EntityGuardian {
  return {
    guardianId: dto.guardianId || uuid(),
    relationship: dto.relationship,
    firstName: sanitizeField(dto.firstName)!,
    lastName: sanitizeField(dto.lastName)!,
    email: sanitizeField(dto.email),
    phone: dto.phone,
    phoneType: dto.phoneType,
    alternatePhone: dto.alternatePhone,
    isPrimary: dto.isPrimary ?? false,
    hasPortalAccess: dto.hasPortalAccess ?? false,
    canPickup: dto.canPickup ?? true,
    employer: sanitizeField(dto.employer),
    occupation: sanitizeField(dto.occupation),
    address: dto.address ? mapAddressDtoToEntity(dto.address) : undefined,
    ...(dto.contactRestricted && { contactRestricted: true }),
    ...(dto.isLegalGuardian !== undefined && { isLegalGuardian: dto.isLegalGuardian }),
    ...(dto.isLocalGuardian !== undefined && { isLocalGuardian: dto.isLocalGuardian }),
    ...(dto.isEmergencyContact !== undefined && { isEmergencyContact: dto.isEmergencyContact }),
  };
}

/**
 * Read shim for the singular-to-array migration. `emergencyContacts` wins when
 * present; the deprecated singular is the fallback for rows written before the
 * array landed. A DDB SET-only update cannot remove the stale singular, so both
 * attributes coexist on migrated rows and the array must be checked first.
 */
function mapEmergencyContactsEntityToDto(entity: Student): EmergencyContactDto[] | undefined {
  if (entity.emergencyContacts) return entity.emergencyContacts.map(mapEmergencyContactEntityToDto);
  return entity.emergencyContact ? [mapEmergencyContactEntityToDto(entity.emergencyContact)] : undefined;
}

function mapEmergencyContactEntityToDto(entity: EntityEmergencyContact): EmergencyContactDto {
  return {
    name: entity.name,
    relationship: entity.relationship,
    phone: entity.phone,
    alternatePhone: entity.alternatePhone,
    priority: entity.priority ?? 1,
  };
}

function mapEmergencyContactDtoToEntity(dto: EmergencyContactDto): EntityEmergencyContact {
  return {
    name: sanitizeField(dto.name)!,
    relationship: sanitizeField(dto.relationship)!,
    phone: dto.phone,
    alternatePhone: dto.alternatePhone,
    priority: dto.priority,
  };
}

function mapMedicalInfoEntityToDto(entity: EntityMedicalInfo): MedicalInfoDto {
  return {
    allergies: entity.allergies,
    medications: entity.medications,
    conditions: entity.conditions,
    dietaryRestrictions: entity.dietaryRestrictions,
    bloodType: undefined,
    notes: entity.notes,
    physicianName: entity.physicianName,
    physicianPhone: entity.physicianPhone,
    insuranceProvider: entity.insuranceProvider,
    insurancePolicyNumber: entity.insurancePolicyNumber,
  };
}

function mapMedicalInfoDtoToEntity(dto: MedicalInfoDto): EntityMedicalInfo {
  return {
    allergies: sanitizeStringArray(dto.allergies),
    medications: sanitizeStringArray(dto.medications),
    conditions: sanitizeStringArray(dto.conditions),
    dietaryRestrictions: sanitizeStringArray(dto.dietaryRestrictions),
    notes: sanitizeField(dto.notes),
    physicianName: sanitizeField(dto.physicianName),
    physicianPhone: dto.physicianPhone,
    insuranceProvider: sanitizeField(dto.insuranceProvider),
    insurancePolicyNumber: sanitizeField(dto.insurancePolicyNumber),
  };
}

function mapAddressDtoToEntity(dto: any): EntityAddress {
  return {
    street1: sanitizeField(dto.street1)!,
    street2: sanitizeField(dto.street2),
    city: sanitizeField(dto.city)!,
    state: sanitizeField(dto.state)!,
    zipCode: dto.zipCode,
    country: sanitizeField(dto.country),

    // Nepal extension fields (Sprint A.1). Omitting them here discarded the
    // only part of a PABSON address that identifies a location: a Nepali
    // address is municipality + ward, and most have no street name at all.
    wardNumber: sanitizeField(dto.wardNumber),
    municipality: sanitizeField(dto.municipality),
    district: sanitizeField(dto.district),
    province: sanitizeField(dto.province),
    landmark: sanitizeField(dto.landmark),
  };
}

// ============================================
// Helpers
// ============================================

export function buildFullName(entity: Pick<Student, 'firstName' | 'middleName' | 'lastName'>): string {
  const parts = [entity.firstName];
  if (entity.middleName) parts.push(entity.middleName);
  parts.push(entity.lastName);
  return parts.join(' ');
}
