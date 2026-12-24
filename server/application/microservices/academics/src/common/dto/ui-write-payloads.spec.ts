/**
 * ACAD-1.B07 (ADR-01): every write body the tenant UI sends today
 * (edforge-saas-frontend main, file references below) validates against its
 * route's schema and carries no field the schema would refuse under
 * `acadStrictDtos=enforce`. A new UI field fails here before it is refused.
 */
import type { ZodTypeAny } from 'zod';
import {
  bulkAttendanceSchema, createAttendanceSchema, updateAttendanceSchema, bulkFinalizeParamsSchema, bulkRecordGradeSchema, bulkUnfinalizeParamsSchema, updateAssessmentSchema, bulkSectionAttendanceSchema, createClassworkItemSchema,
  checkSectionRequestSchema, closeSectionSchema, createClassworkTopicSchema, dropStudentFromSectionSchema, createCourseSchema, createGradingPolicySchema, createSectionSchema, recordAssignmentGradeSchema,
  reorderClassworkItemsSchema, updateClassworkItemSchema, updateClassworkTopicSchema, updateCourseSchema, updateGradingPolicySchema,
  updateSectionAttendanceSchema, updateSectionSchema, studentDuplicateCheckSchema, reEnrollStudentSchema, admissionSchema, studentMergeSchema, createStudentSchema, updateStudentSchema, createEnrollmentSchema, sectionRollNumbersSchema, withdrawStudentSchema, transferStudentSchema, markNoShowSchema, studentTestRecordSchema, linkSharedContactSchema, updateSharedContactSchema, createSiblingDismissalSchema, genericStudentImportSchema, saveImportMappingSchema, createContentStandardSchema, sendStaffMessageSchema, updateMessagingSettingsSchema, sendAbsenceTextSchema, updateAbsenceTemplateSchema, recordMessageConsentSchema, createLearningStandardSchema, learningStandardImportSchema, courseStandardsMigrationSchema, createLearningStandardEquivalenceSchema, addClassworkAttachmentSchema, addStudentDocumentSchema,
  repairSectionCountersSchema, repairGradeMismatchSchema, repairDuplicatesSchema, repairExamScoreStudentsSchema,
} from '@aibrains/shared-types';
import { unknownFields } from './strict-body';

const SCHOOL = '0b3c7d9e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const SECTION = '1c4d8e0f-2a3b-4c5d-9e6f-8091a2b3c4d5';
const STUDENT = '2d5e9f1a-3b4c-4d5e-8f60-91a2b3c4d5e6';
const TOPIC = '3e6f0a2b-4c5d-4e6f-9071-a2b3c4d5e6f7';
const ITEM = '4f7a1b3c-5d6e-4f70-8182-b3c4d5e6f7a8';
const STAFF = '5a8b2c4d-6e7f-4081-9293-c4d5e6f7a8b9';

const letters = [
  { letter: 'A+', minPercentage: 90, maxPercentage: 100, gpaPoints: 4, isPassing: true },
  { letter: 'D', minPercentage: 20, maxPercentage: 89.99, gpaPoints: 1.2, isPassing: false },
];
// PolicyEditor.tsx:133 echoes the server's NG entries back as they were read.
const ngEcho = { letter: 'NG', minPercentage: 0, maxPercentage: 0, gpaPoints: 0, isPassing: false, isTerminalFail: true, displayName: 'Not Graded' };
const policyPayload = {
  policyName: 'Standard grading policy', gpaScale: '4.0', letterGrades: [...letters, ngEcho],
  categoryWeights: [{ categoryId: 'terminal-exam', categoryName: 'Terminal exam', weight: 100, defaultAssessmentCategory: 'summative' }],
  dropLowestScores: [{ categoryId: 'terminal-exam', count: 1 }], roundingRule: 'nearest', minimumPassingGrade: 35, isDefault: true,
};
const coursePayload = {
  courseName: 'Science', academicSubject: 'science', subjectArea: 'science', courseType: 'required', creditType: 'academic',
  credits: 4, typicalDuration: 'year', gradeLevels: ['9', '10'], description: 'Physics and chemistry', objectives: ['Explain motion'],
  periodsPerWeek: 6, curriculumRef: 'CDC_NCF_2076', stateSubjectCode: '007',
  textbooks: [{ type: 'textbook', title: 'Science 9', author: 'CDC', isbn: '9789937', isRequired: true }],
};
const sectionPatch = {
  sectionNumber: 'A', sectionName: '', primaryTeacherId: STAFF, coTeacherIds: [], classPeriodId: '7c0d4e6f-8091-4a2b-b3c4-e6f7a8b9c0d1', maxEnrollment: 40,
};

const UI_PAYLOADS: Array<[string, ZodTypeAny, unknown]> = [
  ['POST grading-policies (PolicyEditor.tsx:142)', createGradingPolicySchema, { ...policyPayload, schoolId: SCHOOL }],
  ['PATCH grading-policies full body with NG echo (PolicyEditor.tsx:140)', updateGradingPolicySchema, policyPayload],
  ['PATCH grading-policies default switch (PoliciesTab.tsx:72)', updateGradingPolicySchema, { isDefault: true }],
  ['POST grades/record, cleared mark (ProgressLenses.tsx:169)', recordAssignmentGradeSchema, {
    studentId: STUDENT, studentName: 'Asha Rai', courseId: 'course-1', courseName: 'Science', sectionId: SECTION, schoolId: SCHOOL,
    termId: 'term-1', academicYearId: 'year-1', teacherId: STAFF,
    assignment: { assignmentId: ITEM, assignmentName: 'Unit test', assignmentType: 'assignment', categoryId: '', possiblePoints: 20 },
  }],
  ['POST grades/record/bulk (RecordMarksStep.tsx:176)', bulkRecordGradeSchema, {
    courseId: 'course-1', courseName: 'Science', sectionId: SECTION, schoolId: SCHOOL, termId: 'term-1', academicYearId: 'year-1',
    teacherId: STAFF, assignment: { assignmentName: 'Unit test', assignmentType: 'assignment', categoryId: 'unit', assessmentCategory: 'formative', possiblePoints: 20, dueDate: '2026-11-20' },
    grades: [{ studentId: STUDENT, studentName: 'Asha Rai', earnedPoints: 18 }, { studentId: 's2', studentName: 'B' }, { studentId: 's3', studentName: 'C', isMissing: true }, { studentId: 's4', studentName: 'D', isExcused: true }],
  }],
  ['POST grades/record/bulk new classwork column (ClassworkEditor.tsx:107)', bulkRecordGradeSchema, {
    courseId: 'course-1', courseName: 'Science', sectionId: SECTION, schoolId: SCHOOL, termId: 'term-1', academicYearId: 'year-1',
    teacherId: STAFF, assignment: { assignmentId: ITEM, assignmentName: 'Quiz 4', assignmentType: 'quiz', categoryId: 'quiz', possiblePoints: 10 },
    grades: [{ studentId: STUDENT, studentName: 'Asha Rai' }],
  }],
  ['POST grades/finalize/bulk (FinalizeStep.tsx:64)', bulkFinalizeParamsSchema, { sectionId: SECTION, termId: 'term-1', schoolId: SCHOOL }],
  ['POST attendance (academics.service.ts:974, no page calls it yet)', createAttendanceSchema, {
    studentId: STUDENT, schoolId: SCHOOL, date: '2026-11-20', status: 'absent', notes: 'Fever', academicYearId: '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0',
  }],
  ['POST attendance/bulk (academics.service.ts:989, no page calls it yet)', bulkAttendanceSchema, {
    date: '2026-11-20', schoolId: SCHOOL, sectionId: SECTION,
    records: [{ studentId: STUDENT, studentName: 'Asha Rai', status: 'present' }, { studentId: STAFF, status: 'late', notes: 'Bus' }],
  }],
  ['PATCH attendance correction (useAttendance.ts:272, no page calls it yet)', updateAttendanceSchema, { status: 'excused', notes: 'Sick', excuseType: 'medical', expectedVersion: 2 }],
  ['POST section-attendance/bulk (TakeAttendanceStep.tsx:130)', bulkSectionAttendanceSchema, {
    date: '2026-11-20', schoolId: SCHOOL, sectionId: SECTION,
    records: [{ studentId: STUDENT, status: 'absent', notes: 'Fever', excuseReason: 'Sick' }, { studentId: STAFF, status: 'present' }],
  }],
  ['PATCH section-attendance (useSectionAttendance.ts:159)', updateSectionAttendanceSchema, { status: 'late', notes: 'Bus', excuseReason: 'Bus', expectedVersion: 3 }],
  ['POST classwork (ClassworkEditor.tsx:103)', createClassworkItemSchema, {
    sectionId: SECTION, schoolId: SCHOOL, type: 'quiz', title: 'Quiz 4', description: 'Fractions', topicId: TOPIC, dueDate: '2026-11-25',
    possiblePoints: 10, categoryId: 'quiz', categoryName: 'Quiz', assessmentCategory: 'formative', status: 'published',
  }],
  ['PATCH classwork with cleared fields (lib/classwork.ts:218)', updateClassworkItemSchema, {
    title: 'Quiz 4b', description: '', topicId: null, dueDate: null, possiblePoints: null, categoryId: null, categoryName: null, assessmentCategory: null, status: 'draft',
  }],
  ['PATCH classwork topic move (ClassworkTab.tsx:483)', updateClassworkItemSchema, { topicId: null }],
  ['PATCH classwork reorder', reorderClassworkItemsSchema, { schoolId: SCHOOL, sectionId: SECTION, items: [{ id: ITEM, type: 'item', sortOrder: 0, topicId: TOPIC }] }],
  ['POST classwork topic', createClassworkTopicSchema, { sectionId: SECTION, schoolId: SCHOOL, name: 'Unit 4' }],
  ['PATCH classwork topic', updateClassworkTopicSchema, { name: 'Unit 4: Fractions', sortOrder: 1 }],
  ['POST sections (ClassroomFormPage.tsx:347)', createSectionSchema, {
    ...sectionPatch, sectionName: 'Grade 9 A', coTeacherIds: undefined, courseId: '8d1e5f70-91a2-4b3c-84d5-f7a8b9c0d1e2', schoolId: SCHOOL, academicYearId: '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0',
  }],
  ['PATCH sections full body (ClassroomFormPage.tsx:347)', updateSectionSchema, sectionPatch],
  ['POST courses (CourseFormPage.tsx:351)', createCourseSchema, { ...coursePayload, schoolId: SCHOOL, courseCode: 'SCI-9' }],
  ['PATCH courses full body (CourseFormPage.tsx:351)', updateCourseSchema, coursePayload],
  ['PATCH courses active toggle (curriculum/$courseId.tsx:606)', updateCourseSchema, { isActive: false }],
  ['POST …/students/:id/re-enroll, the stub\'s body (backend-pending.ts, edforge#1258)', reEnrollStudentSchema, { gradeLevel: '6', entryDate: '2026-05-01', enrollmentType: 'returning' }],
  ['POST …/admissions from the Add student page\'s student and enrollment payloads (AddStudentPage.tsx studentPayload/enrollmentPayload, edforge#1259)', admissionSchema, {
    requestId: '9e2f6a1b-0c3d-4e5f-8a6b-7c8d9e0f1a2b',
    student: {
      schoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', gender: 'female', currentGradeLevel: '1',
      guardians: [{ relationship: 'mother', firstName: 'Kamala', lastName: 'Rai', phone: '9801234567', isPrimary: true, canPickup: true, hasPortalAccess: false }],
    },
    enrollment: { gradeLevel: '1', enrollmentType: 'new', enrollmentDate: '2026-05-01' },
    family: { familyId: STAFF, relationshipNote: 'sibling' },
  }],
  ['POST students/:id/merge (StudentQuickLook.tsx Merge, edforge#1258)', studentMergeSchema, { schoolId: SCHOOL, duplicateStudentId: STUDENT, reason: 'Registered twice', dryRun: true }],
  ['POST students with boarding, transport and parents (AddStudentPage.tsx, edforge#1260)', createStudentSchema, {
    schoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', gender: 'female', currentGradeLevel: '3',
    residency: 'boarder', transportRouteId: 'Route 3', fatherName: 'Hari Rai', motherName: 'Sita Rai', previousSchool: 'Shanti School',
  }],
  ['POST students with guardian roles and a local guardian (AddStudentPage.tsx GuardianDraft.isLegalGuardian, edforge#1261)', createStudentSchema, {
    schoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', gender: 'female', currentGradeLevel: '1',
    guardians: [
      { relationship: 'father', firstName: 'Hari', lastName: 'Rai', phone: '9801234567', isPrimary: true, canPickup: true, hasPortalAccess: false, isLegalGuardian: true },
      { relationship: 'local_guardian', firstName: 'Mina', lastName: 'Gurung', phone: '9807654321', alternatePhone: '014123456', isPrimary: false, canPickup: true, hasPortalAccess: false, isLocalGuardian: true, isEmergencyContact: true },
    ],
  }],
  ['POST students/import, the generic rows (ImportStudentsPage.tsx runImport, lib/school/import.ts importPayload)', genericStudentImportSchema, {
    students: [{ firstName: 'Asha', lastName: 'Sharma', birthDate: '2016-04-14', gender: 'F', gradeLevel: '1', guardianName: 'Sita Sharma', guardianPhone: '9841000000' }], schoolId: SCHOOL,
  }],
  ['POST students/import dry run and background job (ACAD-6.B06, edforge#1263)', genericStudentImportSchema, {
    students: [{ firstName: 'Asha', lastName: 'Sharma', birthDate: '2016-04-14', gender: 'F', gradeLevel: '1' }], schoolId: SCHOOL, dryRun: true, background: false, enrollInAcademicYearId: STAFF,
  }],
  ['POST /messages/staff "Message teachers" (ClassroomsTab.tsx messageTeachers, edforge#1251; no UI caller yet)', sendStaffMessageSchema, { schoolId: SCHOOL, sectionIds: [STAFF], subject: 'Staff meeting', body: 'Please stay after school today.', channels: ['in_app'] }],
  ['POST /messages/guardians/absence "Text guardians" (AttendanceTab.tsx textGuardians, edforge#1251; no UI caller yet)', sendAbsenceTextSchema, { schoolId: SCHOOL, date: '2026-11-20', studentIds: [STUDENT], dryRun: true }],
  ['PUT /messages/guardians/absence/template (ACAD-9.B02, edforge#1251; no UI caller yet)', updateAbsenceTemplateSchema, { language: 'ne-NP', body: '{studentFirstName} was absent from school on {date}.' }],
  ['PUT /messages/consents a guardian\'s SMS consent (ACAD-9.B02, edforge#1251; no UI caller yet)', recordMessageConsentSchema, { schoolId: SCHOOL, studentId: STUDENT, guardianId: 'g-1', channel: 'sms', status: 'granted', evidence: { method: 'signed_form', reference: 'Admission form 2081-014' } }],
  ['PUT /messages/settings school email choice (ACAD-9.B01, edforge#1251; no UI caller yet)', updateMessagingSettingsSchema, { staffEmailEnabled: true }],
  ['POST /academics/repairs/section-counters (ACAD-10.B03, operator only; no UI caller)', repairSectionCountersSchema, { schoolId: SCHOOL, sectionIds: [SECTION], apply: true, confirm: true }],
  ['POST /academics/repairs/grade-mismatch (ACAD-10.B03, operator only; no UI caller)', repairGradeMismatchSchema, { schoolId: SCHOOL, academicYearId: 'y1', items: [{ sectionId: SECTION, studentId: STUDENT }], apply: true, confirm: true }],
  ['POST /academics/repairs/duplicates (ACAD-10.B03, operator only; no UI caller)', repairDuplicatesSchema, { schoolId: SCHOOL, items: [{ survivorStudentId: STUDENT, duplicateStudentId: STAFF }], reason: 'Same child entered twice', apply: true, confirm: true }],
  ['POST /academics/repairs/exam-score-students (ACAD-10.B03, operator only; no UI caller)', repairExamScoreStudentsSchema, { schoolId: SCHOOL, examScoreIds: ['score-1'] }],
  ['POST content-standards "Import a framework" first step (StandardsTab.tsx, edforge#1255; no UI caller yet)', createContentStandardSchema, { title: 'National Curriculum Framework', version: '2076', publisher: 'CDC', publicationYear: 2076 }],
  ['POST learning-standards one outcome under a competency (StandardsTab.tsx, edforge#1255; no UI caller yet)', createLearningStandardSchema, { contentStandardId: STUDENT, learningStandardItemCode: 'SCI.4.1', description: 'Names the parts of a plant', academicSubjectDescriptor: 'Science', gradeLevels: ['4'], parentLearningStandardId: STAFF, learningStandardCategory: 'outcome' }],
  ['POST content-standards/:id/import "Import a framework" (StandardsTab.tsx, edforge#1255; no UI caller yet)', learningStandardImportSchema, { format: 'csv', csv: 'code,text,grades,parentCode\nSCI.4.1,Names the parts of a plant,4,SCI.B2', dryRun: true }],
  ['PATCH courses/:id align to standards (CourseQuickLook.tsx standards block, edforge#1255; no UI caller yet)', updateCourseSchema, { learningStandardIds: [STUDENT, STAFF] }],
  ['POST courses/standards/migrate (ACAD-8.B04; operator action, no UI caller; a dry run unless confirm)', courseStandardsMigrationSchema, { confirm: true }],
  ['PATCH classwork/:id tag standards (ClassworkEditor.tsx, edforge#1255; no UI caller yet)', updateClassworkItemSchema, { learningStandardIds: [STUDENT] }],
  ['POST learning-standards/:id/equivalences crosswalk (ACAD-8.B07; no UI caller yet)', createLearningStandardEquivalenceSchema, { targetLearningStandardId: STAFF, learningStandardEquivalenceStrengthDescriptor: 'strong', effectiveDate: '2026-04-14' }],
  ['POST classwork "Schedule" (ClassworkEditor.tsx schedule button, edforge#1252)', createClassworkItemSchema, { sectionId: STAFF, schoolId: SCHOOL, type: 'material', title: 'Week 1 notes', status: 'scheduled', scheduledAt: '2026-12-01T03:15:00.000Z' }],
  ['POST classwork/:id/attachments a file (ClassworkEditor.tsx attachments, edforge#1252)', addClassworkAttachmentSchema, { kind: 'file', fileName: 'Plants.pdf', fileType: 'application/pdf', fileSize: 2048 }],
  ['POST classwork/:id/attachments a link (ClassworkEditor.tsx attachments, edforge#1252)', addClassworkAttachmentSchema, { kind: 'link', title: 'Video', url: 'https://example.test/plants' }],
  ['POST students/:id/documents birth certificate (AddStudentPage.tsx DocTile birth, edforge#1260)', addStudentDocumentSchema, { documentType: 'birth_certificate', fileName: 'birth-certificate.pdf', fileType: 'application/pdf', fileSize: 120000, issuerDocumentIdentificationCode: '12-34-5678' }],
  ['POST students/:id/documents photo (AddStudentPage.tsx DocTile photo, edforge#1260)', addStudentDocumentSchema, { documentType: 'photo', fileName: 'asha.jpg', fileType: 'image/jpeg', fileSize: 80000 }],
  ['POST …/withdraw with a transfer certificate (edforge#1262; no UI caller yet)', withdrawStudentSchema, { withdrawalDate: '2026-09-01', reason: 'Family moved', exitWithdrawTypeDescriptor: 'Transferred', transferCertificate: { transferCertificateNumber: 'TC-2081-014', issueDate: '2026-09-02' } }],
  ['PUT schools/:s/import-mappings/:source from the Match columns step (ImportStudentsPage.tsx matches, edforge#1263)', saveImportMappingSchema, { label: 'Old SIS', columns: { fullName: 'Student Name', dateOfBirth: 'DOB', gradeLevel: 'Class', guardianPhone: 'Contact number' } }],
  ['POST schools/:s/sibling-dismissals "Not a family" (FamiliesTab.tsx notFamily, edforge#1261)', createSiblingDismissalSchema, { studentIds: [STUDENT, STAFF] }],
  ['POST schools/:s/contacts link siblings\' guardian (ACAD-6.B02, edforge#1261; no UI caller yet)', linkSharedContactSchema, { members: [{ studentId: STUDENT, guardianId: TOPIC }, { studentId: STAFF, guardianId: ITEM }] }],
  ['PATCH schools/:s/contacts/:id one edit for every child (ACAD-6.B02, edforge#1261; no UI caller yet)', updateSharedContactSchema, { phone: '9801234567', alternatePhone: null, email: 'parent@example.com' }],
  ['PATCH students/:id boarding, transport and parents (edforge#1260)', updateStudentSchema, { residency: 'day_scholar', transportRouteId: 'Route 1', fatherName: 'Hari Rai', motherName: 'Sita Rai' }],
  ['POST enrollments transfer-in with lastGradePassed (edforge#1260)', createEnrollmentSchema, {
    studentId: STUDENT, schoolId: SCHOOL, academicYearId: '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0', gradeLevel: '4', enrollmentType: 'transfer', enrollmentDate: '2026-05-01',
    previousSchoolName: 'Shanti School', lastGradePassed: '3',
  }],
  ['PUT sections/:id/roll-numbers bulk edit (edforge#1260.1, POL-A1)', sectionRollNumbersSchema, { items: [{ studentId: STUDENT, rollNumber: '12' }, { studentId: STAFF, rollNumber: null }] }],
  ['POST …/withdraw with a catalog URI (StudentActionDialog.tsx:73)', withdrawStudentSchema, { withdrawalDate: '2026-11-18', reason: 'Moved away', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#Migrated' }],
  ['POST …/transfer with an exit type (ACAD-5.B11)', transferStudentSchema, { newSchoolId: SCHOOL, effectiveDate: '2026-11-18', transferReason: 'Family moved', exitWithdrawTypeDescriptor: 'TransferredToOtherSchool' }],
  ['POST …/no-show with a reason (ACAD-5.B11)', markNoShowSchema, { exitWithdrawTypeDescriptor: 'DroppedOut', notes: 'Never attended' }],
  ['PUT students/:id/test-record (edforge#1258.5, POL-A6)', studentTestRecordSchema, { schoolId: SCHOOL, isTestRecord: true, reason: 'Acceptance-test record' }],
  ['POST students/check-duplicate (useStudents.ts:333)', studentDuplicateCheckSchema, { firstName: 'Priya', lastName: 'Adhikari', dateOfBirth: '2015-02-03', schoolId: SCHOOL }],
  ['POST students/check-duplicate with guardian phones (ACAD-5.B05)', studentDuplicateCheckSchema, { firstName: 'Priya', lastName: 'Adhikari', dateOfBirth: '2015-02-03', schoolId: SCHOOL, guardianPhones: ['+977 980-123-4567'] }],
];

describe('the UI\'s write bodies pass validation and strict fields (ACAD-1.B07)', () => {
  it.each(UI_PAYLOADS)('%s', (_name, schema, body) => {
    const parsed = schema.safeParse(body);
    expect(parsed.success ? [] : parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`)).toEqual([]);
    expect(unknownFields(schema, body)).toEqual([]);
  });

  it('a section PATCH naming isActive is reported, not silently dropped (#1246.7)', () => {
    expect(unknownFields(updateSectionSchema, { ...sectionPatch, isActive: false })).toEqual(['isActive']);
  });

  it('requirement is a writable course field on create and PATCH (ACAD-2.B05)', () => {
    expect(unknownFields(createCourseSchema, { ...coursePayload, schoolId: SCHOOL, courseCode: 'SCI-9', requirement: 'compulsory' })).toEqual([]);
    expect(unknownFields(updateCourseSchema, { requirement: 'school_added' })).toEqual([]);
  });

  it('the classroom form fields waiting on the backend are writable (ACAD-3.B09; ClassroomFormPage.tsx save, classroom-checks.ts CLASSROOM_PENDING)', () => {
    const formFields = {
      meetings: [{ dayOfWeek: 0, classPeriodId: sectionPatch.classPeriodId }, { dayOfWeek: 2, classPeriodId: sectionPatch.classPeriodId }],
      staff: [{ staffId: STAFF, classroomPosition: 'TeacherOfRecord' }, { staffId: STUDENT, classroomPosition: 'AssistantTeacher' }],
      educationalEnvironment: 'Virtual/Online',
      instructionLanguage: 'nep',
    };
    const create = { ...sectionPatch, ...formFields, courseId: '8d1e5f70-91a2-4b3c-84d5-f7a8b9c0d1e2', schoolId: SCHOOL, academicYearId: '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0' };
    const patch = { ...sectionPatch, ...formFields, effectiveDate: '2026-11-20' };
    for (const [schema, body] of [[createSectionSchema, create], [updateSectionSchema, patch]] as const) {
      expect(schema.safeParse(body).success).toBe(true);
      expect(unknownFields(schema, body)).toEqual([]);
    }
    const check = { mode: 'update', schoolId: SCHOOL, sectionId: SECTION, section: patch };
    expect(checkSectionRequestSchema.safeParse(check).success).toBe(true);
    expect(unknownFields(checkSectionRequestSchema, check)).toEqual([]);
  });

  it('keepsDailyRegister is writable on section create and PATCH (ACAD-7.B08, POL-A5)', () => {
    const create = { ...sectionPatch, courseId: '8d1e5f70-91a2-4b3c-84d5-f7a8b9c0d1e2', schoolId: SCHOOL, academicYearId: '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0', keepsDailyRegister: true };
    expect(unknownFields(createSectionSchema, create)).toEqual([]);
    expect(unknownFields(updateSectionSchema, { keepsDailyRegister: false })).toEqual([]);
  });

  it('a classroom drop takes an empty body (today) or a reason and end date (ACAD-3.B04)', () => {
    for (const body of [{}, { reason: 'added_by_mistake', endDate: '2026-11-20' }]) {
      expect(dropStudentFromSectionSchema.safeParse(body).success).toBe(true);
      expect(unknownFields(dropStudentFromSectionSchema, body)).toEqual([]);
    }
    expect(dropStudentFromSectionSchema.safeParse({ reason: 'dropped' }).success).toBe(false);
  });

  it('the close page body is accepted (ACAD-3.B06; CloseClassroomPage.tsx: date, reason, move target or end here)', () => {
    const body = { endDate: '2026-11-20', reason: 'end_of_year', moves: [{ studentIds: [STUDENT], toSectionId: SECTION }] };
    expect(closeSectionSchema.safeParse(body).success).toBe(true);
    expect(unknownFields(closeSectionSchema, body)).toEqual([]);
    expect(closeSectionSchema.parse({ reason: 'merged' }).endRemaining).toBe(true);
  });

  it('bulk unfinalize takes the finalize body, with an optional reason (ACAD-4.B04; no UI caller yet)', () => {
    for (const body of [{ sectionId: SECTION, termId: 'term-1', schoolId: SCHOOL }, { sectionId: SECTION, termId: 'term-1', schoolId: SCHOOL, reason: 'Wrong marks' }]) {
      expect(bulkUnfinalizeParamsSchema.safeParse(body).success).toBe(true);
      expect(unknownFields(bulkUnfinalizeParamsSchema, body)).toEqual([]);
    }
    expect(unknownFields(bulkUnfinalizeParamsSchema, { sectionId: SECTION, termId: 'term-1', schoolId: SCHOOL, studentIds: [STUDENT] })).toEqual(['studentIds']);
  });

  it('an assessment PATCH takes its classroom term and a name, points or due date (ACAD-4.B03; no UI caller yet)', () => {
    const ref = { schoolId: SCHOOL, sectionId: SECTION, courseId: 'course-1', termId: 'term-1' };
    for (const body of [{ ...ref, assignmentName: 'Unit test 2' }, { ...ref, possiblePoints: 25, dueDate: '2026-11-21' }, { ...ref, dueDate: null }]) {
      expect(updateAssessmentSchema.safeParse(body).success).toBe(true);
      expect(unknownFields(updateAssessmentSchema, body)).toEqual([]);
    }
    expect(updateAssessmentSchema.safeParse(ref).success).toBe(false);
    expect(unknownFields(updateAssessmentSchema, { ...ref, assignmentType: 'quiz' })).toEqual(['assignmentType']);
  });

  it('an immutable or unknown course field is reported', () => {
    expect(unknownFields(updateCourseSchema, { courseCode: 'X', isTestRecord: true })).toEqual(['courseCode', 'isTestRecord']);
  });

  it('a classwork PATCH naming type is reported: the type is fixed at create', () => {
    expect(unknownFields(updateClassworkItemSchema, { type: 'quiz' })).toEqual(['type']);
  });
});

describe('POST classwork with only a publish time', () => {
  it('reaches the service with no status, so it can be scheduled', () => {
    const parsed = createClassworkItemSchema.parse({ sectionId: STAFF, schoolId: SCHOOL, type: 'material', title: 'x', scheduledAt: '2026-12-01T03:15:00.000Z' });
    expect(parsed.status).toBeUndefined();
  });
});
