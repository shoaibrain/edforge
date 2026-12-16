/**
 * #1934 — which classroom a scan station's scan marks.
 *
 * A scan at the gate says "this student is here today", not "in this
 * period", so it marks only the classrooms the school keeps its daily
 * register in (`keepsDailyRegister`, POL-A5) that are operational and meet on
 * the day. A student with none of those gets no mark: the station reports it,
 * and the school designates the register classroom or takes the roll call by
 * hand.
 */
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { meetsOn } from '../common/school-calendar';
import { sectionOperational } from '../common/section-operational';
import { associationCoversDate } from '../sections/roster-as-of';

/**
 * The student's classroom memberships in the tenant's school that cover the date. GSI2 keys on the bare
 * student id, which no IAM index condition covers, so a row of another tenant is dropped here as well.
 */
export function membershipsOn(memberships: readonly SectionEnrollment[], tenantId: string, schoolId: string, date: string): SectionEnrollment[] {
  return memberships.filter((m) => m.tenantId === tenantId && m.schoolId === schoolId && associationCoversDate(m as never, date));
}

/** The register classrooms among the student's classrooms that owe a mark on the date. */
export function scanTargets(sections: readonly CourseSection[], date: string, schoolWeek: readonly number[] | null): CourseSection[] {
  return sections.filter((s) =>
    s.keepsDailyRegister === true
    && sectionOperational(s as never)
    && (!schoolWeek || meetsOn(s as never, date, schoolWeek, true) !== false));
}

/** A per-classroom mutation id, so one scan's retry replays each classroom's first outcome. */
export function scanMutationId(scanMutationId: string, sectionId: string): string {
  return `${scanMutationId}#${sectionId}`;
}
