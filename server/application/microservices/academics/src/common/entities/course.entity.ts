/**
 * Course Entity for Academics Service (Curriculum)
 * 
 * Key Structure:
 * - PK: TENANT#{tenantId}
 * - SK: COURSE#{schoolId}#{courseId}
 * 
 * GSI1 (School scope):
 * - GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * - GSI1SK: COURSE#{departmentId}#{courseName}
 */

import type {
  EducationalEnvironment,
  SectionCloseReason,
  SectionStatus,
  SectionMeeting,
  SectionMeetingHistory,
  SectionStaffAssignment,
  SectionStaffHistory,
} from '@aibrains/shared-types';
import {
  BaseEntity,
  EntityKeyBuilder,
  GSIKeyBuilder,
} from './base.entity';
import type {
  AcademicSubjectDescriptor,
  CourseRequirement,
  CurriculumRef,
} from '@aibrains/shared-types';

/**
 * Course entity - represents a course in the curriculum
 */
export interface Course extends BaseEntity {
  entityType: 'COURSE';
  
  // Identity
  courseId: string;
  courseCode: string;  // e.g., 'MATH101'
  courseName: string;
  
  // School reference
  schoolId: string;
  
  // Department
  departmentId?: string;
  departmentName?: string;
  
  // Description
  description?: string;
  objectives?: string[];
  
  // Grade levels this course is offered for
  gradeLevels: string[];
  
  // Credits
  credits: number;
  creditType?: 'academic' | 'elective' | 'honors' | 'ap' | 'ib' | 'dual_enrollment';

  // Subject area (Ed-Fi V6 AcademicSubjectDescriptor rollup; coarse-grained).
  // For curriculum-specific granular subject identity, see `academicSubject` below.
  subjectArea: SubjectArea;

  // Sprint A.2.1 — Curriculum-specific subject identity (Core descriptor).
  // Distinct from `subjectArea` (Ed-Fi rollup). Optional for back-compat with
  // legacy Course rows; A.2.5 backfill populates this for existing PABSON courses.
  // See packages/shared-types/src/descriptors/academic-subject.ts.
  academicSubject?: AcademicSubjectDescriptor;

  // Sprint A.2.1 — CDC/NEB subject code (e.g. "004" for English G12 per NEB).
  // V1 best-guess scope: optional, operators populate when source doc is in hand.
  stateSubjectCode?: string;

  // Sprint A.2.1 — Curriculum reference / edge marker.
  // Discriminates parallel curriculum tracks (CDC NCF 2076 vs Cambridge IGCSE
  // vs IB MYP). Two Course rows can share `academicSubject:'mathematics'`
  // but differ on `curriculumRef`. Optional in V1 for back-compat.
  curriculumRef?: CurriculumRef;

  // Course type (Ed-Fi CourseLevelCharacteristicDescriptor aligned)
  courseType: 'required' | 'elective' | 'enrichment' | 'remedial' | 'honors' | 'ap' | 'ib' | 'dual_enrollment' | 'vocational';
  /** ACAD-2.B05 (#1254.2); rows saved before it derive it on read. */
  requirement?: CourseRequirement;
  /** ACAD-2.B07 (#1254.4): closed to future use, history kept; separate from isActive. */
  archived?: boolean;
  archivedAt?: string | null;
  archivedBy?: string | null;
  
  // Prerequisites
  prerequisites?: string[];  // Course IDs
  corequisites?: string[];
  
  // Scheduling
  typicalDuration: 'semester' | 'year' | 'quarter' | 'trimester';
  periodsPerWeek?: number;
  
  // Status
  isActive: boolean;
  academicYearId?: string;  // If course is year-specific
  
  // Standards alignment
  standards?: CourseStandard[];
  /** ACAD-8.B04 — CourseLearningStandard: ids of the school's learning standards. */
  learningStandardIds?: string[];
  
  // Materials
  textbooks?: CourseMaterial[];
  
  // GSI Keys
  gsi1pk: string;  // TENANT#{tid}#SCHOOL#{schoolId}
  gsi1sk: string;  // COURSE#{departmentId}#{courseName}
}

/**
 * Subject area enumeration
 */
export type SubjectArea = 
  | 'mathematics'
  | 'english_language_arts'
  | 'science'
  | 'social_studies'
  | 'world_languages'
  | 'arts'
  | 'physical_education'
  | 'technology'
  | 'business'
  | 'vocational'
  | 'other';

/**
 * Course standard alignment
 */
export interface CourseStandard {
  standardId: string;
  standardCode: string;
  standardName: string;
  framework: string;  // e.g., 'Common Core', 'NGSS', 'State Standard'
}

/**
 * Course material/textbook
 */
export interface CourseMaterial {
  materialId: string;
  type: 'textbook' | 'workbook' | 'digital' | 'other';
  title: string;
  author?: string;
  publisher?: string;
  isbn?: string;
  edition?: string;
  isRequired: boolean;
}

/**
 * Course Section entity - instance of a course with specific teacher and schedule
 *
 * Key Structure:
 * - PK: TENANT#{tenantId}
 * - SK: SECTION#{schoolId}#{sectionId}
 *
 * GSI1 (School scope):
 * - GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * - GSI1SK: SECTION#{courseId}#{sectionNumber}
 */
export interface CourseSection extends BaseEntity {
  entityType: 'SECTION';

  sectionId: string;
  // Every section is a classroom — a specific offering of a course. Kept
  // optional on the entity only to tolerate reading legacy rows during the
  // homeroom cleanup; new sections always carry a courseId.
  courseId?: string;
  schoolId: string;
  academicYearId: string;
  termId?: string;

  // Denormalized course info for read efficiency
  courseCode?: string;
  courseName?: string;
  subjectArea?: SubjectArea;

  // Section details
  sectionNumber: string;  // e.g., '001', '002'
  sectionName?: string;

  // Teacher (Ed-Fi: StaffSectionAssociation)
  /** #1758: one of the course's gradeLevels. */
  gradeLevel?: string;
  primaryTeacherId?: string;
  primaryTeacherName?: string;
  coTeacherIds?: string[];

  // Physical location
  scheduleId?: string;
  roomId?: string;
  roomNumber?: string;

  // Ed-Fi Master Schedule references (Sprint 3)
  courseOfferingId?: string;   // Ed-Fi: CourseOfferingReference
  classPeriodId?: string;     // Ed-Fi: ClassPeriodReference (Identity service)
  locationId?: string;        // Ed-Fi: LocationReference (Identity service)

  // Denormalized master schedule info
  periodName?: string;
  locationRoomNumber?: string;

  // ACAD-3.B09: weekly meetings (empty → classPeriodId on every school day),
  // StaffSectionAssociations with positions, and their dated history.
  meetings?: SectionMeeting[];
  meetingsBeginDate?: string;
  meetingHistory?: SectionMeetingHistory[];
  staff?: SectionStaffAssignment[];
  staffHistory?: SectionStaffHistory[];
  educationalEnvironment?: EducationalEnvironment;
  /** ACAD-7.B08 (POL-A5): this classroom keeps the daily register. */
  keepsDailyRegister?: boolean;
  instructionLanguage?: string;

  // Enrollment
  maxEnrollment: number;
  currentEnrollment: number;

  // Status
  isActive: boolean;
  /** ACAD-3.B06 lifecycle; absent means open. */
  status?: SectionStatus;
  closedAt?: string;
  closedBy?: string;
  endDate?: string;
  closeReason?: SectionCloseReason;

  // GSI Keys
  gsi1pk: string;  // TENANT#{tid}#SCHOOL#{schoolId}
  gsi1sk: string;  // SECTION#{courseId}#{sectionNumber}
}

/**
 * Create a new CourseSection entity with proper keys
 */
export function createSectionEntity(
  tenantId: string,
  sectionId: string,
  schoolId: string,
  data: Omit<CourseSection, 'tenantId' | 'entityKey' | 'entityType' | 'sectionId' | 'schoolId' | 'gsi1pk' | 'gsi1sk'>
): CourseSection {
  return {
    tenantId,
    entityKey: EntityKeyBuilder.section(schoolId, sectionId),
    entityType: 'SECTION',
    sectionId,
    schoolId,
    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: `SECTION#${data.courseId}#${data.sectionNumber}`,
    ...data,
  };
}

/**
 * Create a new Course entity with proper keys
 */
export function createCourseEntity(
  tenantId: string,
  courseId: string,
  schoolId: string,
  data: Omit<Course, 'tenantId' | 'entityKey' | 'entityType' | 'courseId' | 'schoolId' | 'gsi1pk' | 'gsi1sk'>
): Course {
  const departmentId = data.departmentId || 'general';
  
  return {
    tenantId,
    entityKey: EntityKeyBuilder.course(schoolId, courseId),
    entityType: 'COURSE',
    courseId,
    schoolId,
    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: `COURSE#${departmentId}#${data.courseName.toUpperCase()}`,
    ...data,
  };
}

