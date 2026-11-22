import { markState } from '@aibrains/shared-types';
import type { AssignmentGrade, GradingPolicy } from '../common/entities/grade.entity';

export type EffectiveGradeScale = Pick<GradingPolicy, 'letterGrades' | 'minimumPassingGrade' | 'roundingRule'>;

/** Missing counts as zero and scored counts; blank and excused contribute nothing. */
export function hasScoredAssignment(assignment: AssignmentGrade): boolean {
  const state = markState(assignment);
  return state === 'scored' || state === 'missing';
}
