/**
 * Base Entity Types for Academics Service
 *
 * DynamoDB Single-Table Design:
 * - Table: edforge-academics-{tier}
 * - PK: tenantId (TENANT#{tid})
 * - SK: entityKey (varies by entity type)
 *
 * GSI1 (School-scoped): GSI1PK=TENANT#{tid}#SCHOOL#{schoolId}, GSI1SK={entityType}#{sortValue}
 * GSI2 (Student-centric): GSI2PK={studentId}, GSI2SK={entityType}#{date/year}
 * GSI3 (Date-based attendance): GSI3PK=TENANT#{tid}#SCHOOL#{schoolId}#DATE#{date}, GSI3SK=SCH_ATTEND#{studentId} or SEC_ATTEND#{sectionId}#{studentId}
 */

import { Logger } from '@nestjs/common';
import { dayMarkKey, daySheetKey } from '../services/attendance-day-sheet.format';

const keyLogger = new Logger('KeyBuilder');

/**
 * Base entity interface for all academics entities
 */
export interface BaseEntity {
  tenantId: string;
  entityKey: string;
  entityType: EntityType;
  
  // Audit fields
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
}

/**
 * Entity types in the academics service
 */
export type EntityType =
  | 'STUDENT'
  // CORE-5.B03 — a guardian's portal account linked to a student
  | 'GUARDIAN_LINK'
  // #1976 — a guardian's consent in force, and each change to it
  | 'GUARDIAN_CONSENT'
  | 'GUARDIAN_CONSENT_EVENT'
  | 'ENROLLMENT'
  | 'ATTENDANCE'
  | 'SCHOOL_ATTENDANCE'
  | 'SECTION_ATTENDANCE'
  | 'SECTION_ATTENDANCE_TAKEN'
  | 'STUDENT_MONTHLY_ATTENDANCE'
  | 'GRADE'
  | 'GRADEPOLICY'
  | 'COURSE'
  | 'SECTION'
  | 'SEC_ENROLL'
  | 'SCHEDULE'
  | 'CLASSROOM'
  | 'STANDARD'
  | 'COURSE_OFFERING'
  // ACAD-2.B08 — a school's settings over its archetype curriculum
  | 'CURRICULUM_SETTINGS'
  | 'CLASSWORK'
  | 'CLASSWORK_TOPIC'
  | 'IEMIS_AUDIT_EVENT'
  | 'IEMIS_IMPORT_JOB'
  // ACAD-6.B05 — "not a family" for a sibling suggestion
  | 'SIBLING_DISMISSAL'
  // ACAD-6.B08 — a saved import column mapping
  | 'IMPORT_MAPPING'
  // ACAD-8.B01 — a school's curriculum framework (Ed-Fi ContentStandard)
  | 'CONTENT_STANDARD'
  // ACAD-8.B02 — a learning standard in a content standard
  | 'LEARNING_STANDARD'
  // ACAD-8.B07 — one side of a crosswalk between two frameworks' standards
  | 'LEARNING_STANDARD_EQUIVALENCE'
  // ACAD-8.B09 — a student's stored document; a claimed transfer certificate number
  | 'STUDENT_DOCUMENT'
  | 'RECORD_DOCUMENT'
  | 'STUDENT_LEAVE'
  | 'STUDENT_COLLECTOR'
  | 'STUDENT_NEVER_HAND_TO'
  | 'STUDENT_COLLECTOR_PHOTO_UPLOAD'
  | 'STUDENT_COLLECTOR_FRIENDS'
  // #1778 — one day of a student's pending or approved leave, claimed so two requests cannot overlap
  | 'STUDENT_LEAVE_DAY'
  | 'TRANSFER_CERTIFICATE_NUMBER'
  // #1858 B3 — a certificate the school issued; its serial counter; the one live TC per student
  | 'ISSUED_DOCUMENT'
  | 'ISSUED_DOCUMENT_SERIAL'
  | 'ISSUED_DOCUMENT_ACTIVE'
  // ACAD-9.B01 — a message send and its log; a staff inbox row; a school's messaging choices
  | 'MESSAGE_SEND'
  | 'MESSAGE_INBOX'
  | 'MESSAGE_REMINDER_MARKER'
  | 'MESSAGING_SETTINGS'
  // ACAD-9.B02 — a school's approved absence text; a guardian's recorded consent per channel
  | 'ABSENCE_TEMPLATE'
  | 'MESSAGE_CONSENT'
  // #1779 — one classroom's diary note for one day
  | 'DIARY_ENTRY'
  | 'WA_QUEUE'
  | 'WA_DONE'
  | 'WA_DONE_DAY'
  // #1779 — a school notice; one reader's read/acknowledge receipt
  | 'NOTICE'
  | 'NOTICE_READ'
  // #1779 — a parent-teacher meeting day, a teacher's slot in it, one child's booking lock per teacher
  | 'PTM'
  | 'PTM_SLOT'
  | 'PTM_BOOKING'
  // #1778 — a guardian form and one student's response to it
  | 'GUARDIAN_FORM'
  | 'FORM_RESPONSE'
  // #1779 — one student a tag or group notice reached, per audience generation
  | 'NOTICE_AUDIENCE'
  // #2379 — one comment under a classroom stream post
  | 'STREAM_COMMENT'
  // #2369 — a notice's reminder to non-readers, one per school day
  | 'NOTICE_REMIND'
  // #2421 — when one person was last reminded about a notice or a form
  | 'REMINDED_PARTY'
  // #1779 — a lesson planned for a classroom, marked covered when taught
  | 'LESSON'
  // #2392 — a class period offered for one day's cover, and the substitute's dated staff-section link
  | 'COVER_OFFER'
  | 'COVER_LINK'
  // #2389 — the explicit topic order of a classroom's lesson plan
  | 'LESSON_ORDER'
  // Sprint A.3 — Exam Subsystem
  | 'EXAM'
  | 'EXAM_COURSE'
  | 'EXAM_SCORE'
  // Sprint GB2 — archetype-seeded board-exam definitions (BLE/SEE/NEB)
  | 'BOARD_EXAM'
  // Sprint A.4 — Result Subsystem
  | 'RESULT_CARD'
  // Sprint D.2 — PromotionRule + cross-year handoff
  | 'PROMOTION_RULE'
  // Sprint D.2 — Uniqueness lock paired with PROMOTION_RULE to enforce
  // one-active-rule-per-(schoolId, gradeLevel) under concurrent first-GETs.
  | 'PROMOTION_RULE_LOCK'
  // Sprint D.3 — ExternalAssessment family (BLE / SEE / NEB-11 / NEB-12 foundation).
  | 'RUBRIC_CATEGORY'
  | 'EXTERNAL_EXAM_REGISTRATION'
  // Sprint D.3 — Uniqueness lock paired with EXTERNAL_EXAM_REGISTRATION to
  // enforce one-active-row per (schoolId, studentId, examType, examYear).
  // Mirrors PROMOTION_RULE_LOCK pattern (D.2.1). D.4 controllers write the
  // lock + the registration in a single TransactWriteItems with
  // attribute_not_exists(entityKey).
  | 'EXTERNAL_EXAM_REGISTRATION_LOCK'
  // Sprint D.3 — Symbol-number uniqueness lock. GSI13 alone can NOT
  // enforce uniqueness (DDB GSIs don't reject duplicate partition keys);
  // this lock is the deterministic-key uniqueness primitive at the table
  // PK layer, mirroring the EXTERNAL_EXAM_REGISTRATION_LOCK + PROMOTION_RULE_LOCK
  // pattern. D.4 writes the lock + the registration in a single
  // TransactWriteItems with attribute_not_exists(entityKey) on the lock.
  | 'EXTERNAL_EXAM_SYMBOL_LOCK'
  | 'INTERNAL_ASSESSMENT'
  | 'EXTERNAL_EXAM_ADMIT_CARD'
  | 'EXTERNAL_EXAM_RESULT'
  | 'EXTERNAL_EXAM_RETAKE'
  // EPIC-FB Sprint FB-1.2 — FamilyGroup (sibling linkage for family billing)
  | 'FAMILY'
  | 'FAMILY_MEMBER'
  // #1625 — Ed-Fi Contact, its dedupe lookups and StudentContactAssociation
  | 'CONTACT'
  | 'CONTACT_LOOKUP'
  | 'STUDENT_CONTACT'
  // #1948 — a school's tag, one person's hold of it, and a saved group
  | 'PEOPLE_TAG'
  | 'PEOPLE_TAG_ASSIGN'
  | 'PEOPLE_TAG_NAME'
  | 'PEOPLE_GROUP';

/**
 * Entity key builder for consistent key generation
 */
/**
 * Warn-first guard: logs a warning when key builder receives undefined/null/empty params.
 * Phase 1: warn only (no throw). Phase 2 (Sprint 5): promote to throw BadRequestException.
 */
function warnIfMissing(method: string, params: Record<string, unknown>): void {
  const missing = Object.entries(params).filter(([, v]) => v === undefined || v === null || v === '');
  if (missing.length > 0) {
    const detail = missing.map(([k, v]) => `${k}=${v}`).join(', ');
    keyLogger.warn(`EntityKeyBuilder.${method}: missing params: ${detail} — caller should validate before querying`);
  }
}

export const EntityKeyBuilder = {
  student: (studentId: string): string => {
    warnIfMissing('student', { studentId });
    return `STUDENT#${studentId}`;
  },

  /** CORE-5.B03 — `GUARDIAN_LINK#{userId}#{studentId}`: a user's children are one prefix query. */
  guardianLink: (userId: string, studentId: string): string => {
    warnIfMissing('guardianLink', { userId, studentId });
    return `GUARDIAN_LINK#${userId}#${studentId}`;
  },

  /** CORE-5.B05 — every link row of one user. */
  guardianLinkPrefix: (userId: string): string => {
    warnIfMissing('guardianLinkPrefix', { userId });
    return `GUARDIAN_LINK#${userId}#`;
  },

  enrollment: (schoolId: string, yearId: string, studentId: string): string => {
    warnIfMissing('enrollment', { schoolId, yearId, studentId });
    return `ENROLLMENT#${schoolId}#${yearId}#${studentId}`;
  },

  /** @deprecated Use schoolAttendance or sectionAttendance instead */
  attendance: (date: string, studentId: string): string => {
    warnIfMissing('attendance', { date, studentId });
    return `ATTENDANCE#${date}#${studentId}`;
  },

  /** Changed before any write of a school-day row of this date; see `attendance-day-sheet.ts`. */
  attendanceDayMark: dayMarkKey,

  attendanceDaySheet: daySheetKey,

  schoolAttendance: (date: string, studentId: string): string => {
    warnIfMissing('schoolAttendance', { date, studentId });
    return `SCH_ATTEND#${date}#${studentId}`;
  },

  sectionAttendance: (date: string, sectionId: string, studentId: string): string => {
    warnIfMissing('sectionAttendance', { date, sectionId, studentId });
    return `SEC_ATTEND#${date}#${sectionId}#${studentId}`;
  },

  sectionAttendanceTaken: (date: string, sectionId: string): string => {
    warnIfMissing('sectionAttendanceTaken', { date, sectionId });
    return `SEC_ATTEND_TAKEN#${date}#${sectionId}`;
  },

  /**
   * Per-student per-month attendance aggregate (Layer 2->4; yearMonth = YYYY-MM).
   * schoolId is part of the key: a student with rows for two schools in the same
   * month must not collide on the same base-table SK (the rows are school-owned).
   */
  studentMonthlyAttendance: (schoolId: string, yearMonth: string, studentId: string): string => {
    warnIfMissing('studentMonthlyAttendance', { schoolId, yearMonth, studentId });
    return `MONTHLY_ATTEND#${schoolId}#${yearMonth}#${studentId}`;
  },

  grade: (studentId: string, courseId: string, termId: string): string => {
    warnIfMissing('grade', { studentId, courseId, termId });
    return `GRADE#${studentId}#${courseId}#${termId}`;
  },

  course: (schoolId: string, courseId: string): string => {
    warnIfMissing('course', { schoolId, courseId });
    return `COURSE#${schoolId}#${courseId}`;
  },

  section: (schoolId: string, sectionId: string): string => {
    warnIfMissing('section', { schoolId, sectionId });
    return `SECTION#${schoolId}#${sectionId}`;
  },

  schedule: (schoolId: string, scheduleId: string): string => {
    warnIfMissing('schedule', { schoolId, scheduleId });
    return `SCHEDULE#${schoolId}#${scheduleId}`;
  },

  classroom: (schoolId: string, roomId: string): string => {
    warnIfMissing('classroom', { schoolId, roomId });
    return `CLASSROOM#${schoolId}#${roomId}`;
  },

  gradingPolicy: (schoolId: string, policyId: string): string => {
    warnIfMissing('gradingPolicy', { schoolId, policyId });
    return `GRADEPOLICY#${schoolId}#${policyId}`;
  },

  /** Sprint D.2.1 — PromotionRule entity key. */
  promotionRule: (schoolId: string, ruleId: string): string => {
    warnIfMissing('promotionRule', { schoolId, ruleId });
    return `PROMOTION_RULE#${schoolId}#${ruleId}`;
  },

  /**
   * Sprint D.2.1 — Uniqueness lock key for PromotionRule. Deterministic
   * by (schoolId, gradeLevel) so concurrent first-GETs race exactly one
   * winner via TransactWriteItems + `attribute_not_exists(entityKey)`.
   * Soft-delete of the rule MUST also delete this lock so a fresh active
   * rule can be created later.
   */
  promotionRuleLock: (schoolId: string, gradeLevel: string): string => {
    warnIfMissing('promotionRuleLock', { schoolId, gradeLevel });
    return `PROMOTION_RULE_LOCK#${schoolId}#${gradeLevel}`;
  },

  courseOffering: (schoolId: string, courseOfferingId: string): string => {
    warnIfMissing('courseOffering', { schoolId, courseOfferingId });
    return `SCHOOL#${schoolId}#OFFERING#${courseOfferingId}`;
  },

  classwork: (schoolId: string, sectionId: string, itemId: string): string => {
    warnIfMissing('classwork', { schoolId, sectionId, itemId });
    return `CLASSWORK#${schoolId}#${sectionId}#${itemId}`;
  },

  classworkTopic: (schoolId: string, sectionId: string, topicId: string): string => {
    warnIfMissing('classworkTopic', { schoolId, sectionId, topicId });
    return `CLASSWORK_TOPIC#${schoolId}#${sectionId}#${topicId}`;
  },

  iemisImportJob: (jobId: string): string => {
    warnIfMissing('iemisImportJob', { jobId });
    return `IEMIS_JOB#${jobId}`;
  },

  // Sprint A.3 — Exam Subsystem
  exam: (schoolId: string, examId: string): string => {
    warnIfMissing('exam', { schoolId, examId });
    return `EXAM#${schoolId}#${examId}`;
  },

  examCourse: (examId: string, examCourseId: string): string => {
    warnIfMissing('examCourse', { examId, examCourseId });
    return `EXAM_COURSE#${examId}#${examCourseId}`;
  },

  examScore: (examId: string, examScoreId: string): string => {
    warnIfMissing('examScore', { examId, examScoreId });
    return `EXAM_SCORE#${examId}#${examScoreId}`;
  },

  /**
   * Sprint GB2 — archetype-seeded BoardExam definition. `examType` (e.g. 'BLE',
   * 'SEE', 'NEB_11') is the per-school natural key, so `attribute_not_exists`
   * on this key is the idempotency guard against double-seed.
   */
  boardExam: (schoolId: string, examType: string): string => {
    warnIfMissing('boardExam', { schoolId, examType });
    return `BOARD_EXAM#${schoolId}#${examType}`;
  },

  // Sprint A.4 — Result Subsystem (per-student per-term ResultCard).
  // Keyed by enrollmentId per invariant 3 — preserves cross-AY identity
  // through promotion (D.2.10) enrollment rewrites.
  resultCard: (enrollmentId: string, cardId: string): string => {
    warnIfMissing('resultCard', { enrollmentId, cardId });
    return `RESULT_CARD#${enrollmentId}#${cardId}`;
  },

  resultPublishRun: (schoolId: string, examId: string): string => {
    warnIfMissing('resultPublishRun', { schoolId, examId });
    return `RESULT_PUBLISH_RUN#${schoolId}#${examId}`;
  },

  // ============================================
  // Sprint D.3 — ExternalAssessment family
  // ============================================

  /** D.3.0 — RubricCategory key. Scoped to (schoolId, categoryId). */
  rubricCategory: (schoolId: string, categoryId: string): string => {
    warnIfMissing('rubricCategory', { schoolId, categoryId });
    return `RUBRIC_CATEGORY#${schoolId}#${categoryId}`;
  },

  /** D.3.1 — ExternalExamRegistration key. Scoped to (schoolId, registrationId). */
  externalExamRegistration: (schoolId: string, registrationId: string): string => {
    warnIfMissing('externalExamRegistration', { schoolId, registrationId });
    return `EXT_EXAM_REG#${schoolId}#${registrationId}`;
  },

  /**
   * D.3.1 — Uniqueness-lock key paired with EXTERNAL_EXAM_REGISTRATION.
   * Deterministic by (schoolId, studentId, examType, examYear) so concurrent
   * registrations race exactly one winner via TransactWriteItems +
   * `attribute_not_exists(entityKey)`. Soft-cancel of the registration MUST
   * also delete this lock so re-registration is allowed.
   */
  externalExamRegistrationLock: (
    schoolId: string,
    studentId: string,
    examType: string,
    examYear: number,
  ): string => {
    warnIfMissing('externalExamRegistrationLock', { schoolId, studentId, examType, examYear });
    return `EXT_EXAM_REG_LOCK#${schoolId}#${studentId}#${examType}#${examYear}`;
  },

  /**
   * D.3.1 — Symbol-number uniqueness lock. Deterministic by (examType,
   * examYear, symbolNumber) — the natural-key uniqueness scope for an
   * authority-issued symbol. D.4 writes this lock + the
   * ExternalExamRegistration row in a single TransactWriteItems with
   * `attribute_not_exists(entityKey)` on the lock to enforce
   * cross-row uniqueness. GSI13 (`gsi13pk = symbol#{symbolNumber}`)
   * provides the read-side reverse-lookup only; it does NOT enforce
   * uniqueness (DDB GSIs don't reject duplicate keys).
   */
  externalExamSymbolLock: (
    examType: string,
    examYear: number,
    symbolNumber: string,
  ): string => {
    warnIfMissing('externalExamSymbolLock', { examType, examYear, symbolNumber });
    return `EXT_EXAM_SYMBOL_LOCK#${examType}#${examYear}#${symbolNumber}`;
  },

  /** D.3.2 — InternalAssessment key. Scoped to (registrationId, assessmentId). */
  internalAssessment: (registrationId: string, assessmentId: string): string => {
    warnIfMissing('internalAssessment', { registrationId, assessmentId });
    return `INTERNAL_ASSESSMENT#${registrationId}#${assessmentId}`;
  },

  /** D.3.3 — ExternalExamAdmitCard key. 1:1 with registrationId. */
  externalExamAdmitCard: (registrationId: string): string => {
    warnIfMissing('externalExamAdmitCard', { registrationId });
    return `EXT_ADMIT_CARD#${registrationId}`;
  },

  /** D.3.4 — ExternalExamResult key. 1:1 with registrationId. */
  externalExamResult: (registrationId: string): string => {
    warnIfMissing('externalExamResult', { registrationId });
    return `EXT_EXAM_RESULT#${registrationId}`;
  },

  /** D.3.5 — ExternalExamRetake key. Scoped to (originalResultId, retakeId). */
  externalExamRetake: (originalResultId: string, retakeId: string): string => {
    warnIfMissing('externalExamRetake', { originalResultId, retakeId });
    return `EXT_EXAM_RETAKE#${originalResultId}#${retakeId}`;
  },

  // ============================================
  // EPIC-FB Sprint FB-1.2 — FamilyGroup
  // ============================================

  /** FB-1.2 — Family key. Family rows are tenant-rooted (schoolId lives on GSI1). */
  family: (familyId: string): string => {
    warnIfMissing('family', { familyId });
    return `FAMILY#${familyId}`;
  },

  /** FB-1.2 — FamilyMember link key. Scoped to (familyId, studentId). */
  familyMember: (familyId: string, studentId: string): string => {
    warnIfMissing('familyMember', { familyId, studentId });
    return `FAMILY_MEMBER#${familyId}#${studentId}`;
  },

  /** #1625 — an Ed-Fi Contact, one per person per tenant. */
  contact: (contactId: string): string => {
    warnIfMissing('contact', { contactId });
    return `CONTACT#${contactId}`;
  },

  /** #1625 — sparse dedupe lookup by normalised phone digits. */
  contactPhone: (digits: string, contactId: string): string => {
    warnIfMissing('contactPhone', { digits, contactId });
    return `CONTACT_PHONE#${digits}#${contactId}`;
  },

  /** #1625 — sparse dedupe lookup by normalised email. */
  contactEmail: (email: string, contactId: string): string => {
    warnIfMissing('contactEmail', { email, contactId });
    return `CONTACT_EMAIL#${email}#${contactId}`;
  },

  /** #1625 — StudentContactAssociation; `studentContactPrefix(studentId)` lists a student's contacts. */
  studentContact: (studentId: string, contactId: string): string => {
    warnIfMissing('studentContact', { studentId, contactId });
    return `STUDENT_CONTACT#${studentId}#${contactId}`;
  },

  studentContactPrefix: (studentId: string): string => `STUDENT_CONTACT#${studentId}#`,

  /** #1948 — a school's tag definition. */
  peopleTag: (schoolId: string, tagId: string): string => {
    warnIfMissing('peopleTag', { schoolId, tagId });
    return `TAG#${schoolId}#${tagId}`;
  },

  /** #1948 — one person's hold of a tag; `begins_with` on the person prefix lists their tags. */
  peopleTagAssignment: (schoolId: string, personType: string, personId: string, tagId: string): string => {
    warnIfMissing('peopleTagAssignment', { schoolId, personType, personId, tagId });
    return `TAG_ASSIGN#${schoolId}#${personType}#${personId}#${tagId}`;
  },

  /** #1948 — claims a tag name (trimmed, lower-cased) at a school, so two creates cannot both take it. */
  peopleTagName: (schoolId: string, nameKey: string): string => {
    warnIfMissing('peopleTagName', { schoolId, nameKey });
    return `TAG_NAME#${schoolId}#${nameKey}`;
  },

  /** #1948 — a saved group (static list or rule). */
  peopleGroup: (schoolId: string, groupId: string): string => {
    warnIfMissing('peopleGroup', { schoolId, groupId });
    return `GROUP#${schoolId}#${groupId}`;
  },

  /** ACAD-6.B05 — a dismissed sibling suggestion; `pairKey` is the sorted student ids joined by commas. */
  siblingDismissal: (schoolId: string, pairKey: string): string => {
    warnIfMissing('siblingDismissal', { schoolId, pairKey });
    return `SIBLING_DISMISSAL#${schoolId}#${pairKey}`;
  },

  /** ACAD-6.B08 — a school's saved column mapping for one import source. */
  importMapping: (schoolId: string, source: string): string => {
    warnIfMissing('importMapping', { schoolId, source });
    return `IMPORT_MAPPING#${schoolId}#${source}`;
  },

  /** ACAD-8.B01 — a school's ContentStandard. */
  contentStandard: (schoolId: string, contentStandardId: string): string => {
    warnIfMissing('contentStandard', { schoolId, contentStandardId });
    return `CONTENT_STANDARD#${schoolId}#${contentStandardId}`;
  },
  contentStandardPrefix: (schoolId: string): string => {
    warnIfMissing('contentStandardPrefix', { schoolId });
    return `CONTENT_STANDARD#${schoolId}#`;
  },

  /** ACAD-8.B02 — a school's LearningStandard (the id carries its framework). */
  learningStandard: (schoolId: string, learningStandardId: string): string => {
    warnIfMissing('learningStandard', { schoolId, learningStandardId });
    return `LEARNING_STANDARD#${schoolId}#${learningStandardId}`;
  },
  learningStandardPrefix: (schoolId: string): string => {
    warnIfMissing('learningStandardPrefix', { schoolId });
    return `LEARNING_STANDARD#${schoolId}#`;
  },

  /** ACAD-8.B07 — one side of a LearningStandardEquivalenceAssociation (each pair has two). */
  learningStandardEquivalence: (schoolId: string, sourceId: string, targetId: string): string => {
    warnIfMissing('learningStandardEquivalence', { schoolId, sourceId, targetId });
    return `LS_EQUIVALENCE#${schoolId}#${sourceId}#${targetId}`;
  },
  learningStandardEquivalencePrefix: (schoolId: string, sourceId: string): string => {
    warnIfMissing('learningStandardEquivalencePrefix', { schoolId, sourceId });
    return `LS_EQUIVALENCE#${schoolId}#${sourceId}#`;
  },

  /** ACAD-8.B09 — a student's document. */
  studentDocument: (studentId: string, documentId: string): string => {
    warnIfMissing('studentDocument', { studentId, documentId });
    return `STUDENT_DOCUMENT#${studentId}#${documentId}`;
  },
  studentDocumentPrefix: (studentId: string): string => {
    warnIfMissing('studentDocumentPrefix', { studentId });
    return `STUDENT_DOCUMENT#${studentId}#`;
  },

  /** #1778 — leave a guardian asked for their child. */
  studentLeave: (schoolId: string, studentId: string, leaveId: string): string => {
    warnIfMissing('studentLeave', { schoolId, studentId, leaveId });
    return `STUDENT_LEAVE#${schoolId}#${studentId}#${leaveId}`;
  },
  studentLeavePrefix: (schoolId: string, studentId: string): string => {
    warnIfMissing('studentLeavePrefix', { schoolId, studentId });
    return `STUDENT_LEAVE#${schoolId}#${studentId}#`;
  },
  studentLeaveDay: (schoolId: string, studentId: string, date: string): string => {
    warnIfMissing('studentLeaveDay', { schoolId, studentId, date });
    return `STUDENT_LEAVE_DAY#${schoolId}#${studentId}#${date}`;
  },
  /** #1976 — the consent in force for one guardian of a student at one school (each school is its own controller) and one consent type. */
  guardianConsent: (studentId: string, schoolId: string, guardianId: string, consentType: string): string => {
    warnIfMissing('guardianConsent', { studentId, schoolId, guardianId, consentType });
    return `GUARDIAN_CONSENT#${studentId}#${schoolId}#${guardianId}#${consentType}`;
  },
  guardianConsentPrefix: (studentId: string): string => {
    warnIfMissing('guardianConsentPrefix', { studentId });
    return `GUARDIAN_CONSENT#${studentId}#`;
  },
  /** #1976 — one change to a guardian's consent, never rewritten; sorted by time within the student. */
  guardianConsentEvent: (studentId: string, schoolId: string, guardianId: string, consentType: string, at: string, eventId: string): string => {
    warnIfMissing('guardianConsentEvent', { studentId, schoolId, guardianId, consentType, at, eventId });
    return `GUARDIAN_CONSENT_EVENT#${studentId}#${schoolId}#${guardianId}#${consentType}#${at}#${eventId}`;
  },
  guardianConsentEventPrefix: (studentId: string): string => {
    warnIfMissing('guardianConsentEventPrefix', { studentId });
    return `GUARDIAN_CONSENT_EVENT#${studentId}#`;
  },

  messageSend: (schoolId: string, sendId: string): string => {
    warnIfMissing('messageSend', { schoolId, sendId });
    return `MESSAGE_SEND#${schoolId}#${sendId}`;
  },
  /** Newest first: the sort key carries the time counted down from a fixed ceiling. */
  messageInbox: (schoolId: string, staffId: string, sentAt: string, sendId: string): string => {
    warnIfMissing('messageInbox', { schoolId, staffId, sentAt, sendId });
    return `MESSAGE_INBOX#${schoolId}#${staffId}#${String(9_999_999_999_999 - Date.parse(sentAt)).padStart(13, '0')}#${sendId}`;
  },
  messageInboxPrefix: (schoolId: string, staffId: string): string => {
    warnIfMissing('messageInboxPrefix', { schoolId, staffId });
    return `MESSAGE_INBOX#${schoolId}#${staffId}#`;
  },
  reminderMarker: (schoolId: string, reason: string, sectionId: string, date: string): string => {
    warnIfMissing('reminderMarker', { schoolId, reason, sectionId, date });
    return `MESSAGE_REMINDER#${schoolId}#${reason}#${sectionId}#${date}`;
  },
  /** #1798 — a system message to families or staff (nudge, alert, reminder). */
  systemMessage: (schoolId: string, sendId: string): string => {
    warnIfMissing('systemMessage', { schoolId, sendId });
    return `SYS_MSG#${schoolId}#${sendId}`;
  },
  /** One person's in-app copy of a system message, newest first. */
  systemInbox: (party: string, schoolId: string, at: string, sendId: string): string => {
    warnIfMissing('systemInbox', { party, schoolId, at, sendId });
    return `SYS_INBOX#${party}#${schoolId}#${String(9_999_999_999_999 - Date.parse(at)).padStart(13, '0')}#${sendId}`;
  },
  systemInboxPrefix: (party: string, schoolId: string): string => {
    warnIfMissing('systemInboxPrefix', { party, schoolId });
    return `SYS_INBOX#${party}#${schoolId}#`;
  },
  /** #1798 — a family waiting on the WhatsApp tap queue, newest first. */
  waQueue: (schoolId: string, at: string, sendId: string, party: string): string => {
    warnIfMissing('waQueue', { schoolId, at, sendId, party });
    return `WA_QUEUE#${schoolId}#${String(9_999_999_999_999 - Date.parse(at)).padStart(13, '0')}#${sendId}#${party}`;
  },
  waQueuePrefix: (schoolId: string): string => {
    warnIfMissing('waQueuePrefix', { schoolId });
    return `WA_QUEUE#${schoolId}#`;
  },
  /** #1798 — what staff did with a queued family (kept so a repeat tap changes nothing). */
  waDone: (schoolId: string, sendId: string, party: string): string => {
    warnIfMissing('waDone', { schoolId, sendId, party });
    return `WA_DONE#${schoolId}#${sendId}#${party}`;
  },
  /** The same mark listed under the school day it was made, newest first. Written once with the `waDone` row, never updated. */
  waDoneDay: (schoolId: string, day: string, at: string, sendId: string, party: string): string => {
    warnIfMissing('waDoneDay', { schoolId, day, at, sendId, party });
    return `WA_DONE_DAY#${schoolId}#${day}#${String(9_999_999_999_999 - Date.parse(at)).padStart(13, '0')}#${sendId}#${party}`;
  },
  waDoneDayPrefix: (schoolId: string, day: string): string => {
    warnIfMissing('waDoneDayPrefix', { schoolId, day });
    return `WA_DONE_DAY#${schoolId}#${day}#`;
  },
  /** #1798 — a conversation (direct or group) at a school. */
  conversation: (schoolId: string, conversationId: string): string => {
    warnIfMissing('conversation', { schoolId, conversationId });
    return `CONV#${schoolId}#${conversationId}`;
  },
  /** One message of a conversation, newest first (a countdown of the message number). */
  conversationMessage: (schoolId: string, conversationId: string, seq: number): string => {
    warnIfMissing('conversationMessage', { schoolId, conversationId, seq });
    return `CONV_MSG#${schoolId}#${conversationId}#${String(999_999_999 - seq).padStart(9, '0')}`;
  },
  conversationMessagePrefix: (schoolId: string, conversationId: string): string => {
    warnIfMissing('conversationMessagePrefix', { schoolId, conversationId });
    return `CONV_MSG#${schoolId}#${conversationId}#`;
  },
  /** A party's link to a conversation they are in: its read position, and how the inbox finds it. */
  conversationLink: (party: string, schoolId: string, conversationId: string): string => {
    warnIfMissing('conversationLink', { party, schoolId, conversationId });
    return `MY_CONV#${party}#${schoolId}#${conversationId}`;
  },
  conversationLinkPrefix: (party: string, schoolId: string): string => {
    warnIfMissing('conversationLinkPrefix', { party, schoolId });
    return `MY_CONV#${party}#${schoolId}#`;
  },
  /** #1798 M6 — a file announced for a conversation message; `attState` pending until a message carries it. */
  conversationAttachment: (schoolId: string, conversationId: string, attachmentId: string): string => {
    warnIfMissing('conversationAttachment', { schoolId, conversationId, attachmentId });
    return `CONV_ATT#${schoolId}#${conversationId}#${attachmentId}`;
  },
  /** #2372 — a file announced by a party before the conversation exists; bound to it by the start that names it. */
  conversationDraftAttachment: (schoolId: string, party: string, attachmentId: string): string => {
    warnIfMissing('conversationDraftAttachment', { schoolId, party, attachmentId });
    return `CONV_DRAFT_ATT#${schoolId}#${party}#${attachmentId}`;
  },
  /** #1798 — a staff member who reads the school office inbox: they are pushed when a family writes. ttl 30 days from their last visit. */
  officeWatch: (schoolId: string, staffId: string): string => {
    warnIfMissing('officeWatch', { schoolId, staffId });
    return `OFFICE_WATCH#${schoolId}#${staffId}`;
  },
  officeWatchPrefix: (schoolId: string): string => {
    warnIfMissing('officeWatchPrefix', { schoolId });
    return `OFFICE_WATCH#${schoolId}#`;
  },
  /** Makes a retried send (same client message id) answer the first result. */
  conversationClient: (schoolId: string, party: string, clientMessageId: string): string => {
    warnIfMissing('conversationClient', { schoolId, party, clientMessageId });
    return `CONV_CLIENT#${schoolId}#${party}#${clientMessageId}`;
  },
  /** The one direct conversation between two parties; the two are in sorted order. */
  conversationDirect: (schoolId: string, a: string, b: string): string => {
    warnIfMissing('conversationDirect', { schoolId, a, b });
    const [x, y] = [a, b].sort();
    return `CONV_DIRECT#${schoolId}#${x}#${y}`;
  },
  /** #1798 — one party's message preferences (`guardian:{userId}`, `student:{id}` or `staff:{id}`, per tenant). */
  messagePrefs: (party: string): string => {
    warnIfMissing('messagePrefs', { party });
    return `MSG_PREFS#${party}`;
  },
  /** One browser push subscription of one party; `endpointHash` is the sha256 of the endpoint. */
  pushSubscription: (party: string, endpointHash: string): string => {
    warnIfMissing('pushSubscription', { party, endpointHash });
    return `PUSH_SUB#${party}#${endpointHash}`;
  },
  pushSubscriptionPrefix: (party: string): string => {
    warnIfMissing('pushSubscriptionPrefix', { party });
    return `PUSH_SUB#${party}#`;
  },
  /** One person's delivery marker for one send; written with attribute_not_exists before any channel step. */
  messageDelivery: (schoolId: string, sendRef: string, party: string): string => {
    warnIfMissing('messageDelivery', { schoolId, sendRef, party });
    return `MSG_DELIVERY#${schoolId}#${sendRef}#${party}`;
  },
  messagingSettings: (schoolId: string): string => {
    warnIfMissing('messagingSettings', { schoolId });
    return `MESSAGING_SETTINGS#${schoolId}`;
  },
  absenceTemplate: (schoolId: string): string => {
    warnIfMissing('absenceTemplate', { schoolId });
    return `ABSENCE_TEMPLATE#${schoolId}`;
  },
  messageConsent: (studentId: string, guardianId: string, channel: string): string => {
    warnIfMissing('messageConsent', { studentId, guardianId, channel });
    return `MESSAGE_CONSENT#${studentId}#${guardianId}#${channel}`;
  },
  messageConsentPrefix: (studentId: string): string => {
    warnIfMissing('messageConsentPrefix', { studentId });
    return `MESSAGE_CONSENT#${studentId}#`;
  },
  diaryEntry: (schoolId: string, sectionId: string, date: string): string => {
    warnIfMissing('diaryEntry', { schoolId, sectionId, date });
    return `DIARY#${schoolId}#${sectionId}#${date}`;
  },
  notice: (schoolId: string, noticeId: string): string => {
    warnIfMissing('notice', { schoolId, noticeId });
    return `NOTICE#${schoolId}#${noticeId}`;
  },
  noticeRead: (schoolId: string, noticeId: string, userId: string): string => {
    warnIfMissing('noticeRead', { schoolId, noticeId, userId });
    return `NOTICE_READ#${schoolId}#${noticeId}#${userId}`;
  },
  noticeReadPrefix: (schoolId: string, noticeId: string): string => {
    warnIfMissing('noticeReadPrefix', { schoolId, noticeId });
    return `NOTICE_READ#${schoolId}#${noticeId}#`;
  },
  ptm: (schoolId: string, ptmId: string): string => {
    warnIfMissing('ptm', { schoolId, ptmId });
    return `PTM#${schoolId}#${ptmId}`;
  },
  ptmSlot: (schoolId: string, ptmId: string, teacherUserId: string, startTime: string): string => {
    warnIfMissing('ptmSlot', { schoolId, ptmId, teacherUserId, startTime });
    return `PTM_SLOT#${schoolId}#${ptmId}#${teacherUserId}#${startTime}`;
  },
  ptmSlotPrefix: (schoolId: string, ptmId: string, teacherUserId?: string): string => {
    warnIfMissing('ptmSlotPrefix', { schoolId, ptmId });
    return `PTM_SLOT#${schoolId}#${ptmId}#${teacherUserId ? `${teacherUserId}#` : ''}`;
  },
  ptmBooking: (schoolId: string, ptmId: string, teacherUserId: string, studentId: string): string => {
    warnIfMissing('ptmBooking', { schoolId, ptmId, teacherUserId, studentId });
    return `PTM_BOOKING#${schoolId}#${ptmId}#${teacherUserId}#${studentId}`;
  },
  guardianForm: (schoolId: string, formId: string): string => {
    warnIfMissing('guardianForm', { schoolId, formId });
    return `FORM#${schoolId}#${formId}`;
  },
  formResponse: (schoolId: string, formId: string, studentId: string): string => {
    warnIfMissing('formResponse', { schoolId, formId, studentId });
    return `FORM_RESPONSE#${schoolId}#${formId}#${studentId}`;
  },
  formResponsePrefix: (schoolId: string, formId: string): string => {
    warnIfMissing('formResponsePrefix', { schoolId, formId });
    return `FORM_RESPONSE#${schoolId}#${formId}#`;
  },
  noticeAudience: (schoolId: string, noticeId: string, gen: string, studentId: string): string => {
    warnIfMissing('noticeAudience', { schoolId, noticeId, gen, studentId });
    return `NOTICE_AUDIENCE#${schoolId}#${noticeId}#${gen}#${studentId}`;
  },
  noticeAudiencePrefix: (schoolId: string, noticeId: string): string => {
    warnIfMissing('noticeAudiencePrefix', { schoolId, noticeId });
    return `NOTICE_AUDIENCE#${schoolId}#${noticeId}#`;
  },
  /** #2379 — commentIds sort by creation time, so a post's prefix reads oldest first. */
  streamComment: (schoolId: string, sectionId: string, kind: string, postId: string, commentId: string): string => {
    warnIfMissing('streamComment', { schoolId, sectionId, kind, postId, commentId });
    return `STREAM_COMMENT#${schoolId}#${sectionId}#${kind}#${postId}#${commentId}`;
  },
  streamCommentPrefix: (schoolId: string, sectionId: string, kind: string, postId: string): string => {
    warnIfMissing('streamCommentPrefix', { schoolId, sectionId, kind, postId });
    return `STREAM_COMMENT#${schoolId}#${sectionId}#${kind}#${postId}#`;
  },
  // #2369 — the day's "remind who hasn't read" send for a notice
  noticeRemind: (schoolId: string, noticeId: string, date: string): string => {
    warnIfMissing('noticeRemind', { schoolId, noticeId, date });
    return `NOTICE_REMIND#${schoolId}#${noticeId}#${date}`;
  },
  // #2421 — when one person was last reminded about a notice or a form
  remindedParty: (kind: 'notice' | 'form', schoolId: string, refId: string, party: string): string => {
    warnIfMissing('remindedParty', { kind, schoolId, refId, party });
    return `REMINDED#${kind}#${schoolId}#${refId}#${party}`;
  },
  lesson: (schoolId: string, sectionId: string, lessonId: string): string => {
    warnIfMissing('lesson', { schoolId, sectionId, lessonId });
    return `LESSON#${schoolId}#${sectionId}#${lessonId}`;
  },
  lessonOrder: (schoolId: string, sectionId: string): string => {
    warnIfMissing('lessonOrder', { schoolId, sectionId });
    return `LESSON_ORDER#${schoolId}#${sectionId}`;
  },
};

/**
 * GSI key builders for academics service
 */
/**
 * Warn-first guard for GSI key builders.
 */
function warnIfMissingGSI(method: string, params: Record<string, unknown>): void {
  const missing = Object.entries(params).filter(([, v]) => v === undefined || v === null || v === '');
  if (missing.length > 0) {
    const detail = missing.map(([k, v]) => `${k}=${v}`).join(', ');
    keyLogger.warn(`GSIKeyBuilder.${method}: missing params: ${detail} — caller should validate before querying`);
  }
}

export const GSIKeyBuilder = {
  /**
   * GSI15PK: the sparse running-jobs index the job janitor queries
   * (cost-redesign Sprint 8). Set with `gsi15sk = startedAt` in
   * `markRunning`; REMOVEd by every terminal transition.
   */
  runningJob: (entityType: 'IEMIS_IMPORT_JOB'): string => `RUNNING_JOB#${entityType}`,

  /** GSI1PK (School scope): TENANT#{tid}#SCHOOL#{schoolId} */
  schoolScope: (tenantId: string, schoolId: string): string => {
    warnIfMissingGSI('schoolScope', { tenantId, schoolId });
    return `TENANT#${tenantId}#SCHOOL#${schoolId}`;
  },

  /** GSI1SK (Entity + sort): {entityType}#{sortValue} */
  entitySort: (entityType: EntityType, sortValue: string): string =>
    `${entityType}#${sortValue}`,

  /** GSI3PK (Date-based attendance): TENANT#{tid}#SCHOOL#{schoolId}#DATE#{date} */
  attendanceDate: (tenantId: string, schoolId: string, date: string): string => {
    warnIfMissingGSI('attendanceDate', { tenantId, schoolId, date });
    return `TENANT#${tenantId}#SCHOOL#${schoolId}#DATE#${date}`;
  },

  /** GSI2PK (Student-centric attendance): TENANT#{tid}#STUDENT#{studentId} */
  attendanceStudent: (tenantId: string, studentId: string): string => {
    warnIfMissingGSI('attendanceStudent', { tenantId, studentId });
    return `TENANT#${tenantId}#STUDENT#${studentId}`;
  },

  /**
   * GSI7PK (EMIS / government-ID lookup for students):
   *   TENANT#{tid}#EMIS#{emisStudentId}
   *
   * Used by `StudentsService.findByEmisStudentId` to resolve IEMIS Student IDs
   * to internal `studentId`s (Saraswati / PABSON pilot, Project Midnight Lockin P0.2).
   * GSI7 is overloaded (see `ecs-dynamodb.ts`); queries always scope by exact
   * gsi7pk so the overload is safe.
   */
  emisStudent: (tenantId: string, emisStudentId: string): string => {
    warnIfMissingGSI('emisStudent', { tenantId, emisStudentId });
    return `TENANT#${tenantId}#EMIS#${emisStudentId}`;
  },
};

/**
 * Request context for academics operations
 */
export interface RequestContext {
  userId: string;
  tenantId: string;
  email: string;
  /** From the token's email_verified; email-based scope fallbacks require true. */
  emailVerified?: boolean;
  role: string;
  schoolId?: string;
  jwtToken: string;
  username?: string; // Cognito username for Cognito-first lookups
  /** ACAD-4.B01: the classroom whose staff grant, not the caller's role, authorized this write. */
  sectionStaffGrant?: string;
}

/**
 * Pagination result
 */
export interface PaginatedResult<T> {
  items: T[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
  total?: number;
  /** The read budget ran out before the page filled; resume with the cursor. */
  partial?: boolean;
}

/**
 * Gender type
 */
export type Gender = 'male' | 'female' | 'other' | 'prefer_not_to_say';

/**
 * Student status
 */
export type StudentStatus = 'active' | 'inactive' | 'pending' | 'graduated' | 'transferred' | 'withdrawn' | 'suspended';

/**
 * Enrollment status
 * Note: 'enrolled' and 'active' are treated as equivalent (enrolled is entity, active is DTO alias)
 */
export type EnrollmentStatus =
  | 'enrolled'
  | 'active'         // Alias for enrolled in DTO
  | 'pending'
  | 'provisional'    // Sprint D.2.8 — created by D.2.6 commit; flipped to 'enrolled' by D.2.10 atomic flip on terminal result.published
  | 'withdrawn'
  | 'graduated' 
  | 'transferred'
  | 'suspended'  // Added for completeness
  | 'expelled'   // Added for completeness
  | 'completed'; // Added for completeness

/**
 * Attendance status
 * Extended to include additional statuses from the Zod schema
 */
export type AttendanceStatus = 
  | 'present' 
  | 'absent' 
  | 'late' 
  | 'tardy'           // Alias for late
  | 'excused' 
  | 'half_day'
  | 'early_departure' // Added for schema compatibility
  | 'remote';         // Added for schema compatibility

/**
 * Grade letter — archetype-agnostic string.
 *
 * D.1.2 (2026-05-22) — widened from a hard US-scale enum
 * (`'A+'|'A'|...|'W'`) to `string`. The valid set of letters is now
 * tenant-driven by `GradingPolicyEntity.letterGrades[].letter`. Allows
 * Nepal CEHRD `NG` (Not-Graded) sentinel, future weighted-honors letters,
 * and any archetype-defined scale without an entity-file edit.
 *
 * Runtime validation lives at write time (Zod schema accepts
 * `z.string().max(5)`), not via TS literal-type checks.
 * `scripts/lint/check-no-hardcoded-letter-enums.sh` blocks any future
 * reintroduction of a hardcoded letter union.
 */
export type GradeLetter = string;

