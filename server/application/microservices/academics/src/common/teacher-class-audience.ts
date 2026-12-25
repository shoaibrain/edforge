import { academicFlagOn } from '@app/common-utils';
import type { DataScope } from './services/data-scope.service';

/** The audience filters a notice or a guardian form can carry. */
export interface ClassAudience {
  gradeLevels?: string[];
  sectionIds?: string[];
  tagIds?: string[];
  groupIds?: string[];
}

/**
 * #2423 — a teacher writes notices and forms when `acadTeacherNotices` is on.
 * Off, they are refused exactly as before.
 */
export function teacherNoticesOn(tenantId: string): Promise<boolean> {
  return academicFlagOn('acadTeacherNotices', tenantId);
}

/**
 * The audience is one or more classrooms the teacher teaches today (the data
 * scope's `teachesOnDate` rule) and nothing wider: no grade, tag or group.
 */
export function onlyOwnClassrooms(a: ClassAudience, scope: DataScope): boolean {
  if (scope.type !== 'section' || !a.sectionIds?.length) return false;
  if (a.gradeLevels?.length || a.tagIds?.length || a.groupIds?.length) return false;
  const mine = new Set(scope.sectionIds ?? []);
  return a.sectionIds.every((s) => mine.has(s));
}

/** A teacher's own class item: they wrote it, or it goes only to classrooms they teach (#2369's readers rule). */
export function ownClassItem(item: ClassAudience & { createdBy: string }, scope: DataScope, userId: string): boolean {
  if (scope.type !== 'section') return false;
  return item.createdBy === userId || onlyOwnClassrooms(item, scope);
}
