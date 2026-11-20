/**
 * Course Mappers
 *
 * Translates between DynamoDB Course entity and DTO fields.
 * The entity and DTO share the same field names for courses,
 * so mapping is mostly pass-through with field selection.
 */

import { Course } from '../entities/course.entity';
import {
  CourseResponseDto,
  deriveCourseRequirement,
} from '@aibrains/shared-types';

/**
 * Convert Course entity to CourseResponseDto
 */
export function courseEntityToDto(entity: Course): CourseResponseDto {
  return {
    courseId: entity.courseId,
    schoolId: entity.schoolId,
    tenantId: entity.tenantId,
    courseCode: entity.courseCode,
    courseName: entity.courseName,
    departmentId: entity.departmentId,
    departmentName: entity.departmentName,
    description: entity.description,
    objectives: entity.objectives,
    gradeLevels: entity.gradeLevels,
    credits: entity.credits,
    creditType: entity.creditType,
    subjectArea: entity.subjectArea,
    courseType: entity.courseType,
    requirement: entity.requirement ?? deriveCourseRequirement(entity),
    // Sprint A.2.1 — Course extension fields (round-trip on read).
    academicSubject: entity.academicSubject,
    stateSubjectCode: entity.stateSubjectCode,
    curriculumRef: entity.curriculumRef,
    prerequisites: entity.prerequisites,
    corequisites: entity.corequisites,
    typicalDuration: entity.typicalDuration,
    periodsPerWeek: entity.periodsPerWeek,
    isActive: entity.isActive,
    archived: entity.archived === true,
    ...(entity.archived === true && entity.archivedAt && { archivedAt: entity.archivedAt }),
    academicYearId: entity.academicYearId,
    standards: entity.standards,
    ...(entity.learningStandardIds?.length && { learningStandardIds: entity.learningStandardIds }),
    textbooks: entity.textbooks,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    createdBy: entity.createdBy,
    updatedBy: entity.updatedBy,
  };
}
