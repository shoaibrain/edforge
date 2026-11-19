import type { AssignmentGrade, GradingPolicy } from '../common/entities/grade.entity';

export type EffectiveGradeScale = Pick<GradingPolicy, 'letterGrades' | 'minimumPassingGrade' | 'roundingRule'>;

export function hasScoredAssignment(assignment: AssignmentGrade): boolean {
  return !assignment.isExcused && (assignment.isMissing === true || Number.isFinite(assignment.earnedPoints));
}

export function roundGradePercent(value: number, rule: GradingPolicy['roundingRule'] = 'nearest'): number {
  const scaled = Math.round(value * 100 * 1e6) / 1e6;
  if (rule === 'up') return Math.ceil(scaled) / 100;
  if (rule === 'down') return Math.floor(scaled) / 100;
  return Math.round(scaled) / 100;
}
