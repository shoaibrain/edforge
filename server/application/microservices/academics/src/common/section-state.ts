/**
 * ACAD-3.B10 (#1265.1, ADR-06) — the write lock on a closed classroom. One
 * pure rule (`sectionWriteBlock`) and one guard (`assertSectionOpen`) that
 * every enroll, section-attendance, grade, classwork and classroom-edit write
 * calls with the classroom it names. Writes that already run in a
 * transaction on the section row also carry `SECTION_OPEN` as a condition,
 * so a close cannot slip in between the read and the write.
 *
 * Staged behind the academics flag `acadSectionClosedLock`: off skips the
 * read, warn logs and counts `AcadSectionClosedLock` by route without
 * refusing, enforce refuses with 409 SECTION_CLOSED.
 */
import { ConflictException, Logger } from '@nestjs/common';
import type { CourseLockIssue, SectionLockIssue, TermLockIssue } from '@aibrains/shared-types';
import { decodeKey, flaggedRefusal, forEachQueryPage, academicFlag } from '@app/common-utils';
import type { DynamoDBClientService } from './services/dynamodb-client.service';
import type { Course, CourseSection } from './entities/course.entity';
import type { Grade } from './entities/grade.entity';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from './entities/base.entity';

const logger = new Logger('SectionState');

export function sectionWriteBlock(section: Pick<CourseSection, 'sectionId' | 'status' | 'endDate'>): SectionLockIssue | undefined {
  if (section.status !== 'closed') return undefined;
  return {
    code: 'SECTION_CLOSED',
    message: 'This classroom is closed; reopen it to make changes.',
    meta: { sectionId: section.sectionId, ...(section.endDate && { endDate: section.endDate }) },
  };
}

/** Condition fragment for a write on the section row: the classroom is not closed. */
export const SECTION_OPEN = {
  condition: '(attribute_not_exists(#sectionStatus) OR #sectionStatus <> :sectionClosed)',
  names: { '#sectionStatus': 'status' },
  values: { ':sectionClosed': 'closed' },
} as const;

export async function sectionLockEnforced(tenantId: string): Promise<boolean> {
  return (await academicFlag('acadSectionClosedLock', tenantId)) === 'enforce';
}

export function sectionClosedException(issue: SectionLockIssue): ConflictException {
  return new ConflictException(issue);
}

/**
 * Refuses a write to a closed classroom (under enforce). Pass the section
 * when the caller has already read it; otherwise it is read here.
 */
export async function assertSectionOpen(
  db: DynamoDBClientService,
  context: RequestContext,
  schoolId: string,
  sectionId: string,
  route: string,
  section?: CourseSection | null,
): Promise<void> {
  const mode = await academicFlag('acadSectionClosedLock', context.tenantId);
  if (mode !== 'warn' && mode !== 'enforce') return;
  let row = section;
  if (row === undefined) {
    const client = await db.getClient(context.tenantId, context.jwtToken);
    row = await db.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
  }
  const block = row ? sectionWriteBlock(row) : undefined;
  if (!block) return;
  logger.warn(`write to a closed classroom: route=${route} mode=${mode} sectionId=${sectionId}`);
  if (flaggedRefusal(mode, 'AcadSectionClosedLock', { service: 'academics', route })) throw sectionClosedException(block);
}

/*
 * ACAD-4.B07 (#1265.2, #1265.3, ADR-06) — part 2 of the same rule: a
 * classroom's term with a finalized grade refuses grade and classwork writes
 * for that term (TERM_FINALIZED), and an archived course takes no new
 * classrooms or offerings (COURSE_ARCHIVED). Bulk unfinalize (4.B04) lifts
 * the term lock: the state is the grades themselves. Callers check the
 * classroom first, so SECTION_CLOSED wins over TERM_FINALIZED.
 *
 * Staged behind `acadTermCourseLock` (POL-A4/POL-A6 recommended defaults,
 * unsigned): off skips the reads, warn logs and counts `AcadTermCourseLock`
 * by route, enforce refuses with 409.
 */

export function courseWriteBlock(course: Pick<Course, 'courseId' | 'archived'>): CourseLockIssue | undefined {
  if (course.archived !== true) return undefined;
  return { code: 'COURSE_ARCHIVED', message: 'This course is archived; it takes no new classrooms or offerings.', meta: { courseId: course.courseId } };
}

async function lockMode(tenantId: string): Promise<string | undefined> {
  const mode = await academicFlag('acadTermCourseLock', tenantId);
  return mode === 'warn' || mode === 'enforce' ? mode : undefined;
}

function refuse(mode: string, route: string, issue: CourseLockIssue | TermLockIssue): void {
  logger.warn(`academic write lock: code=${issue.code} route=${route} mode=${mode} meta=${JSON.stringify(issue.meta)}`);
  if (flaggedRefusal(mode, 'AcadTermCourseLock', { service: 'academics', route, code: issue.code })) throw new ConflictException(issue);
}

/** Refuses a new classroom or offering of an archived course (under enforce). */
export async function assertCourseOpen(course: Pick<Course, 'courseId' | 'archived'>, route: string, tenantId: string): Promise<void> {
  const mode = await lockMode(tenantId);
  const block = mode ? courseWriteBlock(course) : undefined;
  if (mode && block) refuse(mode, route, block);
}

/** Whether the classroom has a finalized grade in the course and term, reading until the first one. */
export async function termFinalized(
  db: DynamoDBClientService,
  context: RequestContext,
  schoolId: string,
  sectionId: string,
  courseId: string,
  termId: string,
): Promise<boolean> {
  const client = await db.getClient(context.tenantId, context.jwtToken);
  let found = false;
  await forEachQueryPage<Grade>(async (startKey, limit) => {
    const page = await db.queryGSI<Grade>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `GRADE#${courseId}#${termId}`, 'begins_with',
      'sectionId = :section AND termId = :term AND isFinal = :final', { ':section': sectionId, ':term': termId, ':final': true },
      undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  }, (items) => {
    found = items.length > 0;
    return !found;
  });
  return found;
}

/** Refuses a grade write to a classroom term that has finalized grades (under enforce). */
export async function assertTermOpen(
  db: DynamoDBClientService,
  context: RequestContext,
  schoolId: string,
  sectionId: string,
  courseId: string,
  termId: string,
  route: string,
): Promise<void> {
  const mode = await lockMode(context.tenantId);
  if (!mode || !(await termFinalized(db, context, schoolId, sectionId, courseId, termId))) return;
  refuse(mode, route, {
    code: 'TERM_FINALIZED',
    message: 'This term is finalized for the classroom; reopen it to make changes.',
    meta: { sectionId, courseId, termId },
  });
}

/**
 * Refuses a classwork write when the classroom runs for one term and that
 * term is finalized (under enforce). A classroom without a term spans the
 * year, and its classwork names no term, so it is not locked by one.
 */
export async function assertSectionTermOpen(
  db: DynamoDBClientService,
  context: RequestContext,
  schoolId: string,
  sectionId: string,
  route: string,
): Promise<void> {
  if (!(await lockMode(context.tenantId))) return;
  const client = await db.getClient(context.tenantId, context.jwtToken);
  const section = await db.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
  if (!section?.termId || !section.courseId) return;
  await assertTermOpen(db, context, schoolId, sectionId, section.courseId, section.termId, route);
}
