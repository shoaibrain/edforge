/**
 * School Entity for Identity Service
 * 
 * Key Structure:
 * - PK: TENANT#{tenantId}
 * - SK: SCHOOL#{schoolId}
 */

import {
  BaseEntity,
  EntityKeyBuilder,
  SchoolStatus,
} from './base.entity';
import type { SchoolTypeDescriptor, SchoolBrandingDto, SchoolAddressDto } from '@aibrains/shared-types';

/**
 * School entity stored in DynamoDB
 */
export interface School extends BaseEntity {
  entityType: 'SCHOOL';
  
  // Identity
  schoolId: string;
  schoolCode: string;  // Unique within tenant (used as studentNumber prefix)
  /**
   * External government/EMIS school code (e.g. Nepal IEMIS School Code like
   * `170840012`). Required for PABSON tenants, optional elsewhere. Immutable
   * after school creation (government-issued).
   */
  emisSchoolCode?: string;
  name: string;
  shortName?: string;
  
  // Type
  schoolType: SchoolType;
  gradeRange: GradeRange;
  
  // Contact
  phone?: string;
  email?: string;
  website?: string;
  
  // Address
  address?: SchoolAddress;
  
  // Principal
  principalName?: string;
  principalEmail?: string;
  
  // Status
  status: SchoolStatus;
  /** R4B-8 — the status an archived school returns to when unarchived; removed on unarchive. */
  statusBeforeArchive?: SchoolStatus;
  
  // Configuration
  timezone: string;
  locale: string;
  academicCalendarType: 'semester' | 'quarter' | 'trimester' | 'annual';
  calendarSystem: 'gregorian' | 'bikram_sambat';
  
  // Current academic year
  currentAcademicYearId?: string;
  
  // Statistics
  studentCount?: number;
  staffCount?: number;
  teacherCount?: number;
  
  // Branding
  /**
   * General-purpose logo URL (school cards, AdminWeb list, etc.). Flat field
   * for backward compatibility — predates the `branding` sub-document.
   */
  logoUrl?: string;
  /**
   * Sprint C.0.5 — per-school PDF-rendering metadata: logo S3 key, address
   * lines as shown on letterhead, principal signature, color palette, tax
   * registration numbers. Nullable; existing schools have `branding =
   * undefined` and continue to render PDFs against descriptor defaults.
   *
   * PDF render endpoints (C.1+) prefer `branding.logoS3Key` over `logoUrl`
   * when both are present; the lazy-merge happens at the render endpoint,
   * not in the entity factory.
   */
  branding?: SchoolBrandingDto;

  // Ed-Fi Education Organization Fields
  localEducationAgencyId?: string;   // LEA parent reference (UUID)
  schoolCategories?: string[];       // Ed-Fi: schoolCategoryDescriptor[]
  /**
   * Ed-Fi: schoolTypeDescriptor. Sprint C0.b.4 — typed as the
   * `SchoolTypeDescriptor` enum from shared-types so the entity surface
   * mirrors the runtime Zod validation enforced by `CreateSchoolDtoZ`
   * at the controller boundary. Only valid Ed-Fi descriptor values
   * (`Regular | SpecialEducation | CareerAndTechnical | Alternative`)
   * can land on the persisted row.
   */
  schoolTypeDescriptor?: SchoolTypeDescriptor;
  gradeLevels?: string[];            // Ed-Fi: gradeLevelDescriptor[]
  /**
   * Phase 1 — operational grade-level codes the school uses (subset of
   * shared-types ORDERED_GRADES catalog). When absent on legacy rows,
   * derived on read from `gradeRange.start..gradeRange.end` in
   * schoolEntityToDto so consumers always see a populated array.
   *
   * Example for Saraswati (PABSON):
   *   ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5',
   *    '6', '7', '8', '9', '10']
   */
  enabledGradeLevels?: string[];
  /**
   * Phase 1 — optional per-locale label overrides for the catalog's
   * default grade labels. Outer key is a grade code (must be in
   * enabledGradeLevels); inner key is a locale identifier.
   *
   * Example:
   *   { 'PG': { 'ne-NP': 'प्ले ग्रुप' } }
   *
   * Absent → catalog default labels apply.
   */
  gradeLevelLabels?: Record<string, Record<string, string>>;
  charterStatusDescriptor?: string;  // Ed-Fi: charterStatusDescriptor
  administrativeFundingControlDescriptor?: string;
  titleIPartASchoolDesignationDescriptor?: string;
  identificationCodes?: Array<{ identificationCode: string; educationOrganizationIdentificationSystemDescriptor: string }>;
  institutionTelephones?: Array<{ telephoneNumber: string; institutionTelephoneNumberTypeDescriptor: string }>;
  accountabilityRatings?: Array<{ schoolYear: number; title: string; rating: string; ratingOrganization?: string; ratingDate?: string }>;

  /**
   * GSI8 — cross-tenant IEMIS School Code uniqueness (Sprint 1, S1.3).
   *
   * Sparse: present only when `emisSchoolCode` is set. Absent rows are
   * invisible to the index, so the index cardinality stays at
   * "number of schools with an emisSchoolCode" (small and cheap).
   *
   *   gsi8pk = <emisSchoolCode>         e.g. "31012345"
   *   gsi8sk = TENANT#{tid}#SCHOOL#{sid}   (audit / debug context)
   *
   * Uniqueness is enforced at the service layer: a pre-create query
   * on `gsi8pk = newCode` must return 0 items (409 otherwise). The
   * code is immutable post-save (FIELD_MUTABILITY.immutable), so there's
   * no subsequent re-check on UPDATE paths.
   */
  gsi8pk?: string;
  gsi8sk?: string;
}

/**
 * School type
 */
export type SchoolType = 
  | 'elementary'
  | 'middle'
  | 'high'
  | 'k12'
  | 'charter'
  | 'private'
  | 'vocational'
  | 'special_education';

/**
 * Grade range
 */
export interface GradeRange {
  start: string;  // e.g., 'K', '1', '6', '9'
  end: string;    // e.g., '5', '8', '12'
}

/**
 * School address
 */
export interface SchoolAddress {
  street1: string;
  street2?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  country?: string;
  // Nepal-specific fields
  wardNumber?: string;
  municipality?: string;
  district?: string;
  province?: string;
  // Generic international field
  region?: string;
  landmark?: string;
  timezone?: string;
  /** The DTO carries `latitude`/`longitude` flat; see `schoolAddressDtoToEntity`. */
  coordinates?: {
    latitude: number;
    longitude: number;
  };
}

/**
 * R4B-6 — the DTO's flat `latitude`/`longitude` become `coordinates{}`. A lone
 * latitude or longitude is dropped: one coordinate locates nothing.
 */
export function schoolAddressDtoToEntity(dto: SchoolAddressDto): SchoolAddress;
export function schoolAddressDtoToEntity(dto: SchoolAddressDto | undefined): SchoolAddress | undefined;
export function schoolAddressDtoToEntity(dto: SchoolAddressDto | undefined): SchoolAddress | undefined {
  if (!dto) return undefined;
  const { latitude, longitude, ...rest } = dto;
  const address: SchoolAddress = { ...rest };
  if (typeof latitude === 'number' && typeof longitude === 'number') {
    address.coordinates = { latitude, longitude };
  }
  return address;
}

/**
 * R4B-6 — `coordinates{}` back to the DTO's flat fields. Rows written before
 * the mapping existed stored the DTO as-is, so flat values are read as a
 * fallback.
 */
export function schoolAddressEntityToDto(address: SchoolAddress | undefined): SchoolAddressDto | undefined {
  if (!address) return undefined;
  const { coordinates, ...rest } = address as SchoolAddress & { latitude?: number; longitude?: number };
  const latitude = coordinates?.latitude ?? rest.latitude;
  const longitude = coordinates?.longitude ?? rest.longitude;
  return {
    ...rest,
    ...(typeof latitude === 'number' && { latitude }),
    ...(typeof longitude === 'number' && { longitude }),
  } as SchoolAddressDto;
}

/**
 * Create a new School entity with proper keys
 */
export function createSchoolEntity(
  tenantId: string,
  schoolId: string,
  data: Omit<School, 'tenantId' | 'entityKey' | 'entityType' | 'schoolId'>
): School {
  return {
    tenantId,
    entityKey: EntityKeyBuilder.school(schoolId),
    entityType: 'SCHOOL',
    schoolId,
    ...data,
  };
}

