/**
 * Zod-based DTOs for Academics Service
 * 
 * This file creates NestJS-compatible DTO classes from Zod schemas.
 * Use these DTOs in controllers for automatic validation.
 * 
 * The schemas are defined in @aibrains/shared-types and are the
 * single source of truth for data validation.
 */

import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import * as sharedTypes from '@aibrains/shared-types';
import {
  // Student schemas
  createStudentSchema,
  updateStudentSchema,
  studentFilterSchema,
  studentDescriptorPatchSchema,
  studentMergeSchema,
  studentTestRecordSchema,
  createStudentLoginSchema,
  guardianDirectoryQuerySchema,
  
  // Classroom schemas
  createClassroomSchema,
  updateClassroomSchema,
  enrollStudentInClassSchema,
  bulkEnrollStudentsSchema,
  classroomFilterSchema,
  
  // Attendance schemas
  attendanceFilterSchema,

  // Grade schemas
  createGradeSchema,
  updateGradeSchema,
  bulkGradeSchema,
  gradeFilterSchema,
  createGradingScaleSchema,
  createGradeCategorySchema,
  updateGradeCategorySchema,
  
  // Assignment schemas
  createAssignmentSchema,
  updateAssignmentSchema,
  assignmentFilterSchema,
  studentSubmissionSchema,
  
  // Course schemas
  createCourseSchema,
  updateCourseSchema,
  courseCodeAvailabilityQuerySchema,
  courseUsageQuerySchema,
  gradeLevelRulesQuerySchema,
  setLocalSubjectReplacementSchema,
  unplacedStudentsQuerySchema,
  courseFilterSchema,

  // Section schemas
  createSectionSchema,
  updateSectionSchema,
  sectionFilterSchema,
  enrollStudentInSectionSchema,
  correctSectionBeginDateSchema,

  // CourseOffering schemas
  createCourseOfferingSchema,
  updateCourseOfferingSchema,
  courseOfferingFilterSchema,

  // Exam schemas (Sprint A.3)
  createExamSchema,
  updateExamSchema,
  examFilterSchema,
  examStatusTransitionSchema,
  createExamCourseSchema,
  updateExamCourseSchema,
  examCourseFilterSchema,
  createExamScoreSchema,
  updateExamScoreSchema,
  bulkExamScoreSchema,
  examScoreFilterSchema,

  // ResultCard schemas (Sprint A.4)
  updateResultCardConductSchema,
  updateResultCardRemarkSchema,
  resultCardPublishSchema,
  bulkPublishResultCardsSchema,
  resultCardFilterSchema,

  // Enrollment schemas
  createEnrollmentSchema,
  updateEnrollmentSchema,
  updateEnrollmentStatusSchema,
  withdrawStudentSchema,
  reEnrollStudentSchema,
  linkSharedContactSchema,
  contactListQuerySchema,
  familySearchQuerySchema,
  createSiblingDismissalSchema,
  genericStudentImportSchema,
  importUndoSchema,
  saveImportMappingSchema,
  standardsSchoolQuerySchema,
  messagingSchoolQuerySchema,
  sendStaffMessageSchema,
  messageInboxQuerySchema,
  markSystemMessageReadSchema,
  messagePrefsQuerySchema,
  whatsappQueueQuerySchema,
  whatsappDoneQuerySchema,
  markWhatsappSchema,
  conversationListQuerySchema,
  conversationRecipientsQuerySchema,
  startConversationSchema,
  sendConversationMessageSchema,
  markConversationReadSchema,
  assignConversationSchema,
  closeConversationSchema,
  createConversationAttachmentSchema,
  conversationAttachmentQuerySchema,
  conversationMessagesQuerySchema,
  muteConversationSchema,
  leaveConversationSchema,
  updateMessagePrefsSchema,
  pushSubscribeSchema,
  pushUnsubscribeSchema,
  systemInboxQuerySchema,
  academicAuditQuerySchema,
  repairSectionCountersSchema,
  repairGradeMismatchSchema,
  repairDuplicatesSchema,
  repairExamScoreDuplicatesSchema,
  repairExamScoreStudentsSchema,
  updateMessagingSettingsSchema,
  sendAbsenceTextSchema,
  updateAbsenceTemplateSchema,
  recordMessageConsentSchema,
  messageConsentQuerySchema,
  createContentStandardSchema,
  updateContentStandardSchema,
  createLearningStandardSchema,
  updateLearningStandardSchema,
  learningStandardsQuerySchema,
  learningStandardImportSchema,
  courseStandardsMigrationSchema,
  standardsCoverageQuerySchema,
  createLearningStandardEquivalenceSchema,
  classworkItemScopeQuerySchema,
  addClassworkAttachmentSchema,
  studentDocumentQuerySchema,
  studentLeaveSchoolQuerySchema,
  createStudentLeaveSchema,
  updateStudentLeaveSchema,
  studentLeaveQueueQuerySchema,
  addStudentDocumentSchema,
  matchStudentDocumentsSchema,
  recordDocumentQuerySchema,
  addStaffDocumentSchema,
  addSchoolDocumentSchema,
  addVehicleDocumentSchema,
  expiringDocumentsQuerySchema,
  bulkGradeSheetsSchema,
  issueDocumentSchema,
  issuedDocumentQuerySchema,
  idCardsQuerySchema,
  classGradeSheetsQuerySchema,
  staffIdCardsQuerySchema,
  admitCardsQuerySchema,
  seatPlanQuerySchema,
  examRoutineQuerySchema,
  invigilationRosterQuerySchema,
  reissueDocumentSchema,
  revokeDocumentSchema,
  studentDocumentLegalHoldSchema,
  guardianConsentQuerySchema,
  recordGuardianConsentSchema,
  updateSharedContactSchema,
  movementsQuerySchema,
  admissionSchema,
  transferStudentSchema,
  transferEnrollmentSchema,
  enrollmentFilterSchema,
  closeYearSchema,

  // PromotionRule schemas (Sprint D.2)
  createPromotionRuleSchema,
  updatePromotionRuleSchema,
  promotionRuleFilterSchema,

  // Promotion evaluation + commit (Sprint D.2 Phase 3)
  promotionEvaluationRequestSchema,
  promotionCommitRequestSchema,

  // Family schemas (EPIC-FB Sprint FB-1)
  createFamilySchema,
  updateFamilySchema,
  addFamilyMemberSchema,

  // Staff schemas
  createStaffSchema,
  updateStaffSchema,
  staffFilterSchema,
  
  // Parent schemas
  createParentSchema,
  updateParentSchema,
} from '@aibrains/shared-types';

// ============================================
// Re-export response types from shared-types
// These are used for type annotations, not for validation
// ============================================
export type {
  // Student types
  CreateStudentDto,
  UpdateStudentDto,
  StudentResponseDto,
  StudentListResponseDto,
  StudentFilterDto,
  StudentProfileResponseDto,
  
  // Classroom types
  CreateClassroomDto,
  UpdateClassroomDto,
  ClassroomResponseDto,
  ClassroomListResponseDto,
  EnrollStudentInClassDto,
  BulkEnrollStudentsDto,
  ClassroomFilterDto,
  
  // Attendance types
  CreateAttendanceDto,
  UpdateAttendanceDto,
  AttendanceResponseDto,
  AttendanceListResponseDto,
  BulkAttendanceDto,
  BulkAttendanceResponseDto,
  AttendanceFilterDto,
  AttendanceSummaryDto,
  DailyAttendanceReportDto,
  DailyAttendanceSummaryDto,
  StudentAttendanceSummaryDto,
  
  // Grade types
  CreateGradeDto,
  UpdateGradeDto,
  GradeResponseDto,
  GradeListResponseDto,
  BulkGradeDto,
  GradeFilterDto,
  CreateGradingScaleDto,
  CreateGradeCategoryDto,
  UpdateGradeCategoryDto,
  StudentGradeSummaryDto,
  
  // Assignment types
  CreateAssignmentDto,
  UpdateAssignmentDto,
  AssignmentResponseDto,
  AssignmentListResponseDto,
  AssignmentFilterDto,
  StudentSubmissionDto,
  
  // Enrollment types
  CreateEnrollmentDto,
  UpdateEnrollmentDto,
  UpdateEnrollmentStatusDto,
  WithdrawStudentDto,
  TransferStudentDto,
  TransferEnrollmentDto,
  EnrollmentResponseDto,
  EnrollmentListResponseDto,
  EnrollmentFilterDto,
  EnrollmentSummaryDto,
  CloseYearDto,

  // Staff types
  CreateStaffDto,
  UpdateStaffDto,
  StaffResponseDto,
  StaffListResponseDto,
  StaffFilterDto,
  
  // Course types
  CreateCourseDto,
  UpdateCourseDto,
  CourseResponseDto,
  CourseListResponseDto,
  CourseFilterDto,

  // Section types
  CreateSectionDto,
  UpdateSectionDto,
  SectionResponseDto,
  SectionListResponseDto,
  SectionFilterDto,

  // CourseOffering types
  CreateCourseOfferingDto,
  UpdateCourseOfferingDto,
  CourseOfferingResponseDto,
  CourseOfferingListResponseDto,
  CourseOfferingFilterDto,

  // Parent types
  CreateParentDto,
  UpdateParentDto,
  ParentResponseDto,
  ParentListResponseDto,
} from '@aibrains/shared-types';

// ============================================
// Backward Compatibility Type Aliases
// Map old DTO names to new Zod-based names
// ============================================

/** @deprecated Use CreateAttendanceDto instead */
export type RecordAttendanceDto = import('@aibrains/shared-types').CreateAttendanceDto;

// ============================================
// Student DTOs
// ============================================

export class CreateStudentDtoZ extends createZodDto(createStudentSchema) {}
export class UpdateStudentDtoZ extends createZodDto(updateStudentSchema) {}
export class StudentFilterDtoZ extends createZodDto(studentFilterSchema) {}
export class StudentDescriptorPatchDtoZ extends createZodDto(studentDescriptorPatchSchema) {}
export class StudentMergeDtoZ extends createZodDto(studentMergeSchema) {}
export class StudentTestRecordDtoZ extends createZodDto(studentTestRecordSchema) {}
export class CreateStudentLoginDtoZ extends createZodDto(createStudentLoginSchema) {}
export class GuardianDirectoryQueryDtoZ extends createZodDto(guardianDirectoryQuerySchema) {}

// ============================================
// Classroom DTOs
// ============================================

export class CreateClassroomDtoZ extends createZodDto(createClassroomSchema) {}
export class UpdateClassroomDtoZ extends createZodDto(updateClassroomSchema) {}
export class EnrollStudentInClassDtoZ extends createZodDto(enrollStudentInClassSchema) {}
export class BulkEnrollStudentsDtoZ extends createZodDto(bulkEnrollStudentsSchema) {}
export class ClassroomFilterDtoZ extends createZodDto(classroomFilterSchema) {}

// ============================================
// Attendance DTOs
// ============================================

export class AttendanceFilterDtoZ extends createZodDto(attendanceFilterSchema) {}

// ============================================
// Grade DTOs
// ============================================

export class CreateGradeDtoZ extends createZodDto(createGradeSchema) {}
export class UpdateGradeDtoZ extends createZodDto(updateGradeSchema) {}
export class BulkGradeDtoZ extends createZodDto(bulkGradeSchema) {}
export class GradeFilterDtoZ extends createZodDto(gradeFilterSchema) {}
export class CreateGradingScaleDtoZ extends createZodDto(createGradingScaleSchema) {}
export class CreateGradeCategoryDtoZ extends createZodDto(createGradeCategorySchema) {}
export class UpdateGradeCategoryDtoZ extends createZodDto(updateGradeCategorySchema) {}

// ============================================
// Assignment DTOs
// ============================================

export class CreateAssignmentDtoZ extends createZodDto(createAssignmentSchema) {}
export class UpdateAssignmentDtoZ extends createZodDto(updateAssignmentSchema) {}
export class AssignmentFilterDtoZ extends createZodDto(assignmentFilterSchema) {}
export class StudentSubmissionDtoZ extends createZodDto(studentSubmissionSchema) {}

// ============================================
// Enrollment DTOs
// ============================================

export class CreateEnrollmentDtoZ extends createZodDto(createEnrollmentSchema) {}
export class UpdateEnrollmentDtoZ extends createZodDto(updateEnrollmentSchema) {}
export class UpdateEnrollmentStatusDtoZ extends createZodDto(updateEnrollmentStatusSchema) {}
export class WithdrawStudentDtoZ extends createZodDto(withdrawStudentSchema) {}
export class ReEnrollStudentDtoZ extends createZodDto(reEnrollStudentSchema) {}
export class SaveImportMappingDtoZ extends createZodDto(saveImportMappingSchema) {}
export class StandardsSchoolQueryDtoZ extends createZodDto(standardsSchoolQuerySchema) {}
export class MessagingSchoolQueryDtoZ extends createZodDto(messagingSchoolQuerySchema) {}
export class SendStaffMessageDtoZ extends createZodDto(sendStaffMessageSchema) {}
export class MessageInboxQueryDtoZ extends createZodDto(messageInboxQuerySchema) {}
export class SystemInboxQueryDtoZ extends createZodDto(systemInboxQuerySchema) {}
export class MarkSystemMessageReadDtoZ extends createZodDto(markSystemMessageReadSchema) {}
export class ConversationListQueryDtoZ extends createZodDto(conversationListQuerySchema) {}
export class ConversationRecipientsQueryDtoZ extends createZodDto(conversationRecipientsQuerySchema) {}
export class StartConversationDtoZ extends createZodDto(startConversationSchema) {}
export class SendConversationMessageDtoZ extends createZodDto(sendConversationMessageSchema) {}
export class CreateConversationAttachmentDtoZ extends createZodDto(createConversationAttachmentSchema) {}
export class ConversationAttachmentQueryDtoZ extends createZodDto(conversationAttachmentQuerySchema) {}
export class MarkConversationReadDtoZ extends createZodDto(markConversationReadSchema) {}
export class AssignConversationDtoZ extends createZodDto(assignConversationSchema) {}
export class CloseConversationDtoZ extends createZodDto(closeConversationSchema) {}
export class ConversationMessagesQueryDtoZ extends createZodDto(conversationMessagesQuerySchema) {}
export class MuteConversationDtoZ extends createZodDto(muteConversationSchema) {}
export class LeaveConversationDtoZ extends createZodDto(leaveConversationSchema) {}
export class WhatsappQueueQueryDtoZ extends createZodDto(whatsappQueueQuerySchema) {}
export class WhatsappDoneQueryDtoZ extends createZodDto(whatsappDoneQuerySchema) {}
export class MarkWhatsappDtoZ extends createZodDto(markWhatsappSchema) {}
export class MessagePrefsQueryDtoZ extends createZodDto(messagePrefsQuerySchema) {}
export class UpdateMessagePrefsDtoZ extends createZodDto(updateMessagePrefsSchema) {}
export class PushSubscribeDtoZ extends createZodDto(pushSubscribeSchema) {}
export class PushUnsubscribeDtoZ extends createZodDto(pushUnsubscribeSchema) {}
export class AcademicAuditQueryDtoZ extends createZodDto(academicAuditQuerySchema) {}
export class RepairSectionCountersDtoZ extends createZodDto(repairSectionCountersSchema) {}
export class RepairGradeMismatchDtoZ extends createZodDto(repairGradeMismatchSchema) {}
export class RepairDuplicatesDtoZ extends createZodDto(repairDuplicatesSchema) {}
export class RepairExamScoreStudentsDtoZ extends createZodDto(repairExamScoreStudentsSchema) {}
export class RepairExamScoreDuplicatesDtoZ extends createZodDto(repairExamScoreDuplicatesSchema) {}
export class UpdateMessagingSettingsDtoZ extends createZodDto(updateMessagingSettingsSchema) {}
export class SendAbsenceTextDtoZ extends createZodDto(sendAbsenceTextSchema) {}
export class UpdateAbsenceTemplateDtoZ extends createZodDto(updateAbsenceTemplateSchema) {}
export class RecordMessageConsentDtoZ extends createZodDto(recordMessageConsentSchema) {}
export class MessageConsentQueryDtoZ extends createZodDto(messageConsentQuerySchema) {}
export class CreateContentStandardDtoZ extends createZodDto(createContentStandardSchema) {}
export class UpdateContentStandardDtoZ extends createZodDto(updateContentStandardSchema) {}
export class CreateLearningStandardDtoZ extends createZodDto(createLearningStandardSchema) {}
export class UpdateLearningStandardDtoZ extends createZodDto(updateLearningStandardSchema) {}
export class LearningStandardsQueryDtoZ extends createZodDto(learningStandardsQuerySchema) {}
export class LearningStandardImportDtoZ extends createZodDto(learningStandardImportSchema) {}
export class CourseStandardsMigrationDtoZ extends createZodDto(courseStandardsMigrationSchema) {}
export class StandardsCoverageQueryDtoZ extends createZodDto(standardsCoverageQuerySchema) {}
export class CreateLearningStandardEquivalenceDtoZ extends createZodDto(createLearningStandardEquivalenceSchema) {}
export class ClassworkItemScopeQueryDtoZ extends createZodDto(classworkItemScopeQuerySchema) {}
export class AddClassworkAttachmentDtoZ extends createZodDto(addClassworkAttachmentSchema) {}
export class StudentDocumentQueryDtoZ extends createZodDto(studentDocumentQuerySchema) {}
export class AddStudentDocumentDtoZ extends createZodDto(addStudentDocumentSchema) {}
export class MatchStudentDocumentsDtoZ extends createZodDto(matchStudentDocumentsSchema) {}
export class RecordDocumentQueryDtoZ extends createZodDto(recordDocumentQuerySchema) {}
export class AddStaffDocumentDtoZ extends createZodDto(addStaffDocumentSchema) {}
export class AddSchoolDocumentDtoZ extends createZodDto(addSchoolDocumentSchema) {}
export class AddVehicleDocumentDtoZ extends createZodDto(addVehicleDocumentSchema) {}
export class ExpiringDocumentsQueryDtoZ extends createZodDto(expiringDocumentsQuerySchema) {}
export class IssuedDocumentQueryDtoZ extends createZodDto(issuedDocumentQuerySchema) {}
export class BulkGradeSheetsDtoZ extends createZodDto(bulkGradeSheetsSchema) {}
export class IssueDocumentDtoZ extends createZodDto(issueDocumentSchema) {}
export class IdCardsQueryDtoZ extends createZodDto(idCardsQuerySchema) {}
export class ClassGradeSheetsQueryDtoZ extends createZodDto(classGradeSheetsQuerySchema) {}
export class StaffIdCardsQueryDtoZ extends createZodDto(staffIdCardsQuerySchema) {}
export class AdmitCardsQueryDtoZ extends createZodDto(admitCardsQuerySchema) {}
export class SeatPlanQueryDtoZ extends createZodDto(seatPlanQuerySchema) {}
export class ExamRoutineQueryDtoZ extends createZodDto(examRoutineQuerySchema) {}
export class InvigilationRosterQueryDtoZ extends createZodDto(invigilationRosterQuerySchema) {}
export class ReissueDocumentDtoZ extends createZodDto(reissueDocumentSchema) {}
export class RevokeDocumentDtoZ extends createZodDto(revokeDocumentSchema) {}
export class StudentDocumentLegalHoldDtoZ extends createZodDto(studentDocumentLegalHoldSchema) {}
export class GuardianConsentQueryDtoZ extends createZodDto(guardianConsentQuerySchema) {}
export class RecordGuardianConsentDtoZ extends createZodDto(recordGuardianConsentSchema) {}
export class StudentLeaveSchoolQueryDtoZ extends createZodDto(studentLeaveSchoolQuerySchema) {}
export class CreateStudentLeaveDtoZ extends createZodDto(createStudentLeaveSchema) {}
export class UpdateStudentLeaveDtoZ extends createZodDto(updateStudentLeaveSchema) {}
export class StudentLeaveQueueQueryDtoZ extends createZodDto(studentLeaveQueueQuerySchema) {}
export class GenericStudentImportDtoZ extends createZodDto(genericStudentImportSchema) {}
export class ImportUndoDtoZ extends createZodDto(importUndoSchema) {}
export class CreateSiblingDismissalDtoZ extends createZodDto(createSiblingDismissalSchema) {}
export class FamilySearchQueryDtoZ extends createZodDto(familySearchQuerySchema) {}
export class LinkSharedContactDtoZ extends createZodDto(linkSharedContactSchema) {}
export class UpdateSharedContactDtoZ extends createZodDto(updateSharedContactSchema) {}
export class ContactListQueryDtoZ extends createZodDto(contactListQuerySchema) {}
export class MovementsQueryDtoZ extends createZodDto(movementsQuerySchema) {}
export class AdmissionDtoZ extends createZodDto(admissionSchema) {}
export class TransferStudentDtoZ extends createZodDto(transferStudentSchema) {}
export class TransferEnrollmentDtoZ extends createZodDto(transferEnrollmentSchema) {}
export class EnrollmentFilterDtoZ extends createZodDto(enrollmentFilterSchema) {}
/** W1C-2.5 (#1554) — `dryRun` lists the year-end outcomes and writes nothing. */
export const closeYearBodySchema = closeYearSchema.extend({ dryRun: z.boolean().optional() });
export class CloseYearDtoZ extends createZodDto(closeYearBodySchema) {}

// ============================================
// Staff DTOs
// ============================================

export class CreateStaffDtoZ extends createZodDto(createStaffSchema) {}
export class UpdateStaffDtoZ extends createZodDto(updateStaffSchema) {}
export class StaffFilterDtoZ extends createZodDto(staffFilterSchema) {}

// ============================================
// Parent DTOs
// ============================================

export class CreateParentDtoZ extends createZodDto(createParentSchema) {}
export class UpdateParentDtoZ extends createZodDto(updateParentSchema) {}

// ============================================
// Course DTOs
// ============================================

export class CreateCourseDtoZ extends createZodDto(createCourseSchema) {}
export class UpdateCourseDtoZ extends createZodDto(updateCourseSchema) {}
export class CourseFilterDtoZ extends createZodDto(courseFilterSchema) {}
export class CourseCodeAvailabilityQueryDtoZ extends createZodDto(courseCodeAvailabilityQuerySchema) {}
export class CourseUsageQueryDtoZ extends createZodDto(courseUsageQuerySchema) {}
export class GradeLevelRulesQueryDtoZ extends createZodDto(gradeLevelRulesQuerySchema) {}
export class SetLocalSubjectReplacementDtoZ extends createZodDto(setLocalSubjectReplacementSchema) {}
export class UnplacedStudentsQueryDtoZ extends createZodDto(unplacedStudentsQuerySchema) {}

// ============================================
// Section DTOs
// ============================================

export class CreateSectionDtoZ extends createZodDto(createSectionSchema) {}
export class UpdateSectionDtoZ extends createZodDto(updateSectionSchema) {}
export class SectionFilterDtoZ extends createZodDto(sectionFilterSchema) {}
export class EnrollStudentInSectionDtoZ extends createZodDto(enrollStudentInSectionSchema) {}
export class CorrectSectionBeginDateDtoZ extends createZodDto(correctSectionBeginDateSchema) {}
export class SectionEligibleStudentsQueryDtoZ extends createZodDto(sharedTypes.sectionEligibleStudentsQuerySchema) {}
export class SectionRosterPdfQueryDtoZ extends createZodDto(sharedTypes.sectionRosterPdfQuerySchema) {}
export class SectionGradeMismatchQueryDtoZ extends createZodDto(sharedTypes.sectionGradeMismatchQuerySchema) {}
export class CloseSectionDtoZ extends createZodDto(sharedTypes.closeSectionSchema) {}
export class ReopenSectionDtoZ extends createZodDto(sharedTypes.reopenSectionSchema) {}
export class MoveStudentBetweenSectionsDtoZ extends createZodDto(sharedTypes.moveStudentBetweenSectionsSchema) {}
export class SectionRollNumbersDtoZ extends createZodDto(sharedTypes.sectionRollNumbersSchema) {}
export class DropStudentFromSectionDtoZ extends createZodDto(sharedTypes.dropStudentFromSectionSchema) {}
export class BatchEnrollStudentsInSectionDtoZ extends createZodDto(sharedTypes.batchEnrollStudentsInSectionSchema) {}
export class SectionIdentifierAvailabilityQueryDtoZ extends createZodDto(sharedTypes.sectionIdentifierAvailabilityQuerySchema) {}
export class SectionAvailabilityQueryDtoZ extends createZodDto(sharedTypes.sectionAvailabilityQuerySchema) {}

// ============================================
// CourseOffering DTOs
// ============================================

export class CreateCourseOfferingDtoZ extends createZodDto(createCourseOfferingSchema) {}
export class UpdateCourseOfferingDtoZ extends createZodDto(updateCourseOfferingSchema) {}
export class CourseOfferingFilterDtoZ extends createZodDto(courseOfferingFilterSchema) {}

// ============================================
// Exam DTOs (Sprint A.3)
// ============================================

export class CreateExamDtoZ extends createZodDto(createExamSchema) {}
export class UpdateExamDtoZ extends createZodDto(updateExamSchema) {}
export class ExamFilterDtoZ extends createZodDto(examFilterSchema) {}
export class ExamStatusTransitionDtoZ extends createZodDto(examStatusTransitionSchema) {}

export class CreateExamCourseDtoZ extends createZodDto(createExamCourseSchema) {}
export class UpdateExamCourseDtoZ extends createZodDto(updateExamCourseSchema) {}
export class ExamCourseFilterDtoZ extends createZodDto(examCourseFilterSchema) {}

export class CreateExamScoreDtoZ extends createZodDto(createExamScoreSchema) {}
export class UpdateExamScoreDtoZ extends createZodDto(updateExamScoreSchema) {}
export class BulkExamScoreDtoZ extends createZodDto(bulkExamScoreSchema) {}
export class ExamScoreFilterDtoZ extends createZodDto(examScoreFilterSchema) {}

// ============================================
// ResultCard DTOs (Sprint A.4)
// ============================================

export class UpdateResultCardConductDtoZ extends createZodDto(updateResultCardConductSchema) {}
export class UpdateResultCardRemarkDtoZ extends createZodDto(updateResultCardRemarkSchema) {}
export class ResultCardPublishDtoZ extends createZodDto(resultCardPublishSchema) {}
export class BulkPublishResultCardsDtoZ extends createZodDto(bulkPublishResultCardsSchema) {}
export class ResultCardFilterDtoZ extends createZodDto(resultCardFilterSchema) {}

// ============================================
// PromotionRule DTOs (Sprint D.2)
// ============================================
// Used at the API boundary so the global ZodValidationPipe enforces
// createPromotionRuleSchema / updatePromotionRuleSchema before the
// controller method runs. Don't replace these with the TS-interface
// shapes from PromotionRulesService — that bypasses validation.

export class CreatePromotionRuleDtoZ extends createZodDto(createPromotionRuleSchema) {}
export class UpdatePromotionRuleDtoZ extends createZodDto(updatePromotionRuleSchema) {}
export class PromotionRuleFilterDtoZ extends createZodDto(promotionRuleFilterSchema) {}

// ============================================
// Promotion evaluation + commit DTOs (Sprint D.2 Phase 3)
// ============================================
// D.2.5 batch evaluation accepts optional enrollmentIds[] to restrict scope.
// D.2.6 commit accepts decisions[] with refined targetGradeLevel constraint
// + intra-request duplicate-enrollment guard (Z-schema enforces both).

export class PromotionEvaluationRequestDtoZ extends createZodDto(promotionEvaluationRequestSchema) {}
export class PromotionCommitRequestDtoZ extends createZodDto(promotionCommitRequestSchema) {}

// ============================================
// Family DTOs (EPIC-FB Sprint FB-1)
// ============================================

export class CreateFamilyDtoZ extends createZodDto(createFamilySchema) {}
export class UpdateFamilyDtoZ extends createZodDto(updateFamilySchema) {}
export class AddFamilyMemberDtoZ extends createZodDto(addFamilyMemberSchema) {}

// ============================================
// Academic write bodies validated from ACAD-1.B07 on (#1246.7)
// ============================================

export class CreateGradingPolicyDtoZ extends createZodDto(sharedTypes.createGradingPolicySchema) {}
export class UpdateGradingPolicyDtoZ extends createZodDto(sharedTypes.updateGradingPolicySchema) {}
export class RecordAssignmentGradeDtoZ extends createZodDto(sharedTypes.recordAssignmentGradeSchema) {}
export class BulkRecordGradeDtoZ extends createZodDto(sharedTypes.bulkRecordGradeSchema) {}
export class BulkFinalizeGradesDtoZ extends createZodDto(sharedTypes.bulkFinalizeParamsSchema) {}
export class BulkUnfinalizeGradesDtoZ extends createZodDto(sharedTypes.bulkUnfinalizeParamsSchema) {}
export class UpdateAssessmentDtoZ extends createZodDto(sharedTypes.updateAssessmentSchema) {}
export class CreateSectionAttendanceDtoZ extends createZodDto(sharedTypes.createSectionAttendanceSchema) {}
export class BulkSectionAttendanceDtoZ extends createZodDto(sharedTypes.bulkSectionAttendanceSchema) {}
export class UpdateSectionAttendanceDtoZ extends createZodDto(sharedTypes.updateSectionAttendanceSchema) {}
export class CreateClassworkItemDtoZ extends createZodDto(sharedTypes.createClassworkItemSchema) {}
export class UpdateClassworkItemDtoZ extends createZodDto(sharedTypes.updateClassworkItemSchema) {}
export class ReorderClassworkItemsDtoZ extends createZodDto(sharedTypes.reorderClassworkItemsSchema) {}
export class CreateClassworkTopicDtoZ extends createZodDto(sharedTypes.createClassworkTopicSchema) {}
export class UpdateClassworkTopicDtoZ extends createZodDto(sharedTypes.updateClassworkTopicSchema) {}
export class DiaryQueryDtoZ extends createZodDto(sharedTypes.diaryQuerySchema) {}
export class DiarySchoolQueryDtoZ extends createZodDto(sharedTypes.diarySchoolQuerySchema) {}
export class SaveDiaryEntryDtoZ extends createZodDto(sharedTypes.saveDiaryEntrySchema) {}
export class ClassroomStreamQueryDtoZ extends createZodDto(sharedTypes.classroomStreamQuerySchema) {}
export class StreamSchoolQueryDtoZ extends createZodDto(sharedTypes.streamSchoolQuerySchema) {}
export class CreateStreamCommentDtoZ extends createZodDto(sharedTypes.createStreamCommentSchema) {}
export class StreamCommentVisibilityDtoZ extends createZodDto(sharedTypes.streamCommentVisibilitySchema) {}
export class NoticeSchoolQueryDtoZ extends createZodDto(sharedTypes.noticeSchoolQuerySchema) {}
export class NoticeListQueryDtoZ extends createZodDto(sharedTypes.noticeListQuerySchema) {}
export class CreateNoticeDtoZ extends createZodDto(sharedTypes.createNoticeSchema) {}
export class UpdateNoticeDtoZ extends createZodDto(sharedTypes.updateNoticeSchema) {}

// #1948 — tags and saved groups
export class CreatePeopleTagDtoZ extends createZodDto(sharedTypes.createPeopleTagSchema) {}
export class WatchListAddDtoZ extends createZodDto(sharedTypes.watchListAddSchema) {}
export class WatchListSettingsDtoZ extends createZodDto(sharedTypes.watchListSettingsSchema) {}
export class UpdatePeopleTagDtoZ extends createZodDto(sharedTypes.updatePeopleTagSchema) {}
export class UpdatePeopleTagMembersDtoZ extends createZodDto(sharedTypes.updatePeopleTagMembersSchema) {}
export class CreatePeopleGroupDtoZ extends createZodDto(sharedTypes.createPeopleGroupSchema) {}
export class UpdatePeopleGroupDtoZ extends createZodDto(sharedTypes.updatePeopleGroupSchema) {}
export class PreviewPeopleGroupDtoZ extends createZodDto(sharedTypes.previewPeopleGroupSchema) {}
export class PtmSchoolQueryDtoZ extends createZodDto(sharedTypes.ptmSchoolQuerySchema) {}
export class PtmListQueryDtoZ extends createZodDto(sharedTypes.ptmListQuerySchema) {}
export class CreatePtmDtoZ extends createZodDto(sharedTypes.createPtmSchema) {}
export class UpdatePtmDtoZ extends createZodDto(sharedTypes.updatePtmSchema) {}
export class CreatePtmSlotsDtoZ extends createZodDto(sharedTypes.createPtmSlotsSchema) {}
export class PtmSlotsQueryDtoZ extends createZodDto(sharedTypes.ptmSlotsQuerySchema) {}
export class BookPtmSlotDtoZ extends createZodDto(sharedTypes.bookPtmSlotSchema) {}
export class UpdatePtmSlotDtoZ extends createZodDto(sharedTypes.updatePtmSlotSchema) {}
export class GuardianFormSchoolQueryDtoZ extends createZodDto(sharedTypes.guardianFormSchoolQuerySchema) {}
export class GuardianFormListQueryDtoZ extends createZodDto(sharedTypes.guardianFormListQuerySchema) {}
export class CreateGuardianFormDtoZ extends createZodDto(sharedTypes.createGuardianFormSchema) {}
export class UpdateGuardianFormDtoZ extends createZodDto(sharedTypes.updateGuardianFormSchema) {}
export class SubmitGuardianFormResponseDtoZ extends createZodDto(sharedTypes.submitGuardianFormResponseSchema) {}
export class GuardianFormResponsesQueryDtoZ extends createZodDto(sharedTypes.guardianFormResponsesQuerySchema) {}
export class CreateResidenceDtoZ extends createZodDto(sharedTypes.createResidenceSchema) {}
export class UpdateResidenceDtoZ extends createZodDto(sharedTypes.updateResidenceSchema) {}
export class SaveResidenceRoomDtoZ extends createZodDto(sharedTypes.saveResidenceRoomSchema) {}
export class StartResidencyDtoZ extends createZodDto(sharedTypes.startResidencySchema) {}
export class MoveResidencyDtoZ extends createZodDto(sharedTypes.moveResidencySchema) {}
export class EndResidencyDtoZ extends createZodDto(sharedTypes.endResidencySchema) {}
export class ListResidenciesQueryDtoZ extends createZodDto(sharedTypes.listResidenciesQuerySchema) {}
export class HostelFeePreviewQueryDtoZ extends createZodDto(sharedTypes.hostelFeePreviewQuerySchema) {}
export class CreateResidentialLeaveDtoZ extends createZodDto(sharedTypes.createResidentialLeaveSchema) {}
export class FamilyResidentialLeaveDtoZ extends createZodDto(sharedTypes.familyResidentialLeaveSchema) {}
export class FamilyLeaveAgreementDtoZ extends createZodDto(sharedTypes.familyLeaveAgreementSchema) {}
export class ExtendResidentialLeaveDtoZ extends createZodDto(sharedTypes.extendResidentialLeaveSchema) {}
export class DecideResidentialLeaveDtoZ extends createZodDto(sharedTypes.decideResidentialLeaveSchema) {}
export class ResidentialLeaveMovementDtoZ extends createZodDto(sharedTypes.residentialLeaveMovementSchema) {}
export class ResidentialLeaveExitDtoZ extends createZodDto(sharedTypes.residentialLeaveExitSchema) {}
export class CancelResidentialLeaveDtoZ extends createZodDto(sharedTypes.cancelResidentialLeaveSchema) {}
export class ListResidentialLeavesQueryDtoZ extends createZodDto(sharedTypes.listResidentialLeavesQuerySchema) {}
export class SaveRollCallDtoZ extends createZodDto(sharedTypes.saveRollCallSchema) {}
export class RollCallAlertsQueryDtoZ extends createZodDto(sharedTypes.rollCallAlertsQuerySchema) {}
export class CreateMealPlanDtoZ extends createZodDto(sharedTypes.createMealPlanSchema) {}
export class UpdateMealPlanDtoZ extends createZodDto(sharedTypes.updateMealPlanSchema) {}
export class SetMealSubscriptionDtoZ extends createZodDto(sharedTypes.setMealSubscriptionSchema) {}
export class EndMealSubscriptionDtoZ extends createZodDto(sharedTypes.endMealSubscriptionSchema) {}
export class ListMealSubscriptionsQueryDtoZ extends createZodDto(sharedTypes.listMealSubscriptionsQuerySchema) {}
export class SaveMealServiceDtoZ extends createZodDto(sharedTypes.saveMealServiceSchema) {}
export class MealHeadcountQueryDtoZ extends createZodDto(sharedTypes.mealHeadcountQuerySchema) {}
export class LessonSchoolQueryDtoZ extends createZodDto(sharedTypes.lessonSchoolQuerySchema) {}
export class CreateLessonDtoZ extends createZodDto(sharedTypes.createLessonSchema) {}
export class UpdateLessonDtoZ extends createZodDto(sharedTypes.updateLessonSchema) {}
export class ReorderLessonPlanDtoZ extends createZodDto(sharedTypes.reorderLessonPlanSchema) {}
export class LessonCoverageQueryDtoZ extends createZodDto(sharedTypes.lessonCoverageQuerySchema) {}
