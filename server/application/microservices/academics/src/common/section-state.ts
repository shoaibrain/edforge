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
import type { SectionLockIssue } from '@aibrains/shared-types';
import { flag, flaggedRefusal } from '@app/common-utils';
import type { DynamoDBClientService } from './services/dynamodb-client.service';
import type { CourseSection } from './entities/course.entity';
import { EntityKeyBuilder, type RequestContext } from './entities/base.entity';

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

export async function sectionLockEnforced(): Promise<boolean> {
  return (await flag('academics', 'acadSectionClosedLock')) === 'enforce';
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
  const mode = await flag('academics', 'acadSectionClosedLock');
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
