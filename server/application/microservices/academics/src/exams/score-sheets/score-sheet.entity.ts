/**
 * #2380 — score sheet rows, change requests and per-version mark history.
 * All three sit in the tenant partition under the exam, read by key prefix:
 * no index is added.
 *
 *   EXAM_SCORE_SHEET#{examId}#{examCourseId}#{sectionId}#{part}
 *   EXAM_SCORE_CHANGE#{examId}#{requestId}
 *   EXAM_SCORE_HISTORY#{examId}#{examScoreId}#{version, 8 digits}
 *
 * A sheet with no row is `entering` at version 0.
 */
import type {
  ExamScoreHistoryEntryDto,
  ExamScoreSource,
  ScoreChangeRequestStatus,
  ScoreSheetHistoryEntryDto,
  ScoreSheetState,
} from '@aibrains/shared-types';
import type { BaseEntity } from '../../common/entities/base.entity';

type Row<T extends string> = Omit<BaseEntity, 'entityType'> & { entityType: T };

export interface ScoreSheetEntity extends Row<'EXAM_SCORE_SHEET'> {
  examId: string;
  schoolId: string;
  examCourseId: string;
  sectionId: string;
  part: string;
  state: ScoreSheetState;
  submittedBy?: string;
  submittedAt?: string;
  checkedBy?: string;
  checkedAt?: string;
  lockedBy?: string;
  lockedAt?: string;
  returnedBy?: string;
  returnedAt?: string;
  returnNote?: string;
  history: ScoreSheetHistoryEntryDto[];
}

export interface ScoreMarkSnapshot {
  rawScore?: number;
  componentScores?: Record<string, number>;
  notTaking?: boolean;
}

export interface ScoreChangeRequestEntity extends Row<'EXAM_SCORE_CHANGE'> {
  requestId: string;
  examId: string;
  schoolId: string;
  examCourseId: string;
  enrollmentId: string;
  studentId: string;
  sectionIds: string[];
  parts: string[];
  examScoreId?: string;
  current?: ScoreMarkSnapshot & { version: number };
  proposed: ScoreMarkSnapshot;
  reason: string;
  status: ScoreChangeRequestStatus;
  requestedBy: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  /** Set when a TenantAdmin decided their own request: nobody else saw it. */
  noSecondPerson?: true;
}

export interface ExamScoreHistoryEntity extends Row<'EXAM_SCORE_HISTORY'> {
  examId: string;
  schoolId: string;
  examScoreId: string;
  scoreVersion: number;
  action: ExamScoreHistoryEntryDto['action'];
  rawScore?: number;
  componentScores?: Record<string, number>;
  notTaking?: boolean;
  isActive: boolean;
  source?: ExamScoreSource;
  changeRequestId?: string;
}

export const ScoreSheetKeys = {
  sheetPrefix: (examId: string): string => `EXAM_SCORE_SHEET#${examId}#`,
  sheet: (examId: string, examCourseId: string, sectionId: string, part: string): string =>
    `EXAM_SCORE_SHEET#${examId}#${examCourseId}#${sectionId}#${part}`,
  changePrefix: (examId: string): string => `EXAM_SCORE_CHANGE#${examId}#`,
  change: (examId: string, requestId: string): string => `EXAM_SCORE_CHANGE#${examId}#${requestId}`,
  historyPrefix: (examId: string, examScoreId: string): string => `EXAM_SCORE_HISTORY#${examId}#${examScoreId}#`,
  history: (examId: string, examScoreId: string, version: number): string =>
    `EXAM_SCORE_HISTORY#${examId}#${examScoreId}#${String(version).padStart(8, '0')}`,
};
