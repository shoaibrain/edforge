/**
 * Section Mappers
 *
 * Translates between DynamoDB CourseSection entity and DTO fields.
 */

import { CourseSection } from '../entities/course.entity';
import { SectionResponseDto } from '@aibrains/shared-types';
import { currentStaff } from '../../sections/section-staff';

/**
 * Convert CourseSection entity to SectionResponseDto
 */
export function sectionEntityToDto(entity: CourseSection): SectionResponseDto {
  return {
    sectionId: entity.sectionId,
    tenantId: entity.tenantId,
    version: entity.version,
    courseId: entity.courseId,
    courseCode: entity.courseCode,
    courseName: entity.courseName,
    subjectArea: entity.subjectArea,
    schoolId: entity.schoolId,
    academicYearId: entity.academicYearId,
    termId: entity.termId,
    sectionNumber: entity.sectionNumber,
    sectionName: entity.sectionName,
    ...(entity.gradeLevel ? { gradeLevel: entity.gradeLevel } : {}),
    primaryTeacherId: entity.primaryTeacherId,
    primaryTeacherName: entity.primaryTeacherName,
    coTeacherIds: entity.coTeacherIds,
    roomId: entity.roomId,
    roomNumber: entity.roomNumber,
    courseOfferingId: entity.courseOfferingId,
    classPeriodId: entity.classPeriodId,
    locationId: entity.locationId,
    periodName: entity.periodName,
    locationRoomNumber: entity.locationRoomNumber,
    meetings: entity.meetings ?? [],
    meetingsBeginDate: entity.meetingsBeginDate,
    staff: currentStaff(entity),
    staffHistory: entity.staffHistory,
    meetingHistory: entity.meetingHistory,
    educationalEnvironment: entity.educationalEnvironment,
    ...(entity.keepsDailyRegister !== undefined && { keepsDailyRegister: entity.keepsDailyRegister }),
    instructionLanguage: entity.instructionLanguage,
    maxEnrollment: entity.maxEnrollment,
    currentEnrollment: entity.currentEnrollment,
    isActive: entity.isActive,
    status: entity.status ?? 'open',
    closedAt: entity.closedAt,
    endDate: entity.endDate,
    closeReason: entity.closeReason,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    createdBy: entity.createdBy,
    updatedBy: entity.updatedBy,
  };
}
