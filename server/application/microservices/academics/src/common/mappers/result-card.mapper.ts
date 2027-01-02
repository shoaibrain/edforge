/**
 * ResultCard Mapper — Sprint A.4.2 + A.4.4 + A.4.5
 *
 * Entity ↔ DTO translation. Shape mirrors exam.mapper.ts convention.
 */

import { ResultCard } from '../entities/result-card.entity';
import type { ResultCardResponseDto } from '@aibrains/shared-types';

export function resultCardEntityToDto(entity: ResultCard): ResultCardResponseDto {
  return {
    cardId: entity.cardId,
    tenantId: entity.tenantId,
    schoolId: entity.schoolId,
    enrollmentId: entity.enrollmentId,
    studentId: entity.studentId,
    studentIdentity: entity.studentIdentity,
    ...(entity.attendance && { attendance: entity.attendance }),
    examId: entity.examId,
    termId: entity.termId,
    academicYearId: entity.academicYearId,
    courseScores: entity.courseScores,
    totalScore: entity.totalScore,
    totalMaxMarks: entity.totalMaxMarks,
    termGpa: entity.termGpa,
    overallGrade: entity.overallGrade,
    percentage: entity.percentage,
    division: entity.division ?? null,
    result: entity.result,
    gradingPolicyId: entity.gradingPolicyId,
    gradingPolicyName: entity.gradingPolicyName,
    minimumPassingGrade: entity.minimumPassingGrade,
    classRank: entity.classRank ?? null,
    sectionRank: entity.sectionRank ?? null,
    conduct: entity.conduct ?? null,
    classTeacherRemark: entity.classTeacherRemark ?? null,
    status: entity.status,
    publishedAt: entity.publishedAt ?? null,
    publishedBy: entity.publishedBy ?? null,
    ...(entity.publishError && { publishError: entity.publishError }),
    ...(entity.leftOutAt && { leftOutAt: entity.leftOutAt }),
    ...(entity.gradingKey && { gradingKey: entity.gradingKey }),
    isTerminalExam: entity.isTerminalExam,
    version: entity.version,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    createdBy: entity.createdBy,
    updatedBy: entity.updatedBy,
  };
}
