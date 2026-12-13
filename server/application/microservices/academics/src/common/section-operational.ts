/**
 * #1664 (ATT-S2.01) — the base rule for which sections attendance surfaces
 * count: the classroom has a course (legacy homeroom rows do not) and is
 * active (a legacy string `'true'` counts as true). The DynamoDB filters on
 * these reads keep only the entity type and the academic year; `isActive` is
 * checked here so a string flag is not dropped by an `isActive = true` filter.
 *
 * - Operational surfaces (sections summary, overview, backlog) also need the
 *   classroom open: a closed one takes no new marks.
 * - A report over past days (monthly missing registers) keeps a closed
 *   classroom up to and including its last day (`endDate`).
 */
import type { CourseSection } from './entities/course.entity';

type SectionState = Pick<CourseSection, 'courseId' | 'status' | 'endDate'> & { isActive?: boolean | string };

export function isLive(flag: unknown): boolean {
  return flag === true || flag === 'true';
}

function base(section: SectionState): boolean {
  return !!section.courseId && isLive(section.isActive);
}

export function sectionOperational(section: SectionState): boolean {
  return base(section) && section.status !== 'closed';
}

export function sectionOpenOn(section: SectionState, date: string): boolean {
  if (!base(section)) return false;
  return section.status !== 'closed' || (!!section.endDate && date <= section.endDate);
}
