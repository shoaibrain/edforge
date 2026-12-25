import type { DataScope, DataScopeService } from './data-scope.service';

type WorkRow = { studentId?: string; sectionId?: string; recordedBy?: string; createdBy?: string };

/**
 * `filterByStudentScope` for marks and attendance rows: a teacher also keeps the rows of their
 * classrooms of an ended school year, and the rows they recorded themselves.
 */
export function filterByWorkScope<T extends WorkRow>(
  dataScope: Pick<DataScopeService, 'filterByStudentScope'>, scope: DataScope, items: T[], userId: string,
): T[] {
  if (scope.type !== 'section' || !scope.pastRosters) return dataScope.filterByStudentScope(scope, items);
  const current = new Set(scope.studentIds);
  const past = new Map(scope.pastRosters.map((r) => [r.sectionId, new Set(r.studentIds)]));
  return items.filter((item) => !!item.studentId && (
    current.has(item.studentId)
    || !!past.get(item.sectionId ?? '')?.has(item.studentId)
    || item.recordedBy === userId || item.createdBy === userId
  ));
}
