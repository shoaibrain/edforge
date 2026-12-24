/**
 * The day a StudentSectionAssociation begins (Ed-Fi BeginDate), when a school
 * records it later than it happened.
 */
import { BadRequestException } from '@nestjs/common';
import { localIsoDate, queryEveryPage, decodeKey } from '@app/common-utils';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { IdentityClientService } from '../common/services/identity-client.service';

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

export type SchoolEnrollmentDates = { entryDate?: string; enrollmentDate?: string };

function refuse(message: string, meta: Record<string, unknown>): never {
  throw new BadRequestException({ code: 'SECTION_BEGIN_DATE_INVALID', message, meta });
}

/** Not in the future, inside the classroom's term (or year), and not before the student joined the school. */
export async function assertBeginDate(
  identity: IdentityClientService | undefined,
  context: RequestContext,
  schoolId: string,
  section: CourseSection,
  schoolEnrollment: SchoolEnrollmentDates,
  beginDate: string,
): Promise<void> {
  const today = localIsoDate((await identity?.getTenantTimezone?.(context)) ?? null);
  if (beginDate > today) refuse('The start date can be today or an earlier date.', { beginDate });

  const term = section.termId ? await identity?.getAcademicSession(schoolId, section.termId, context) : undefined;
  const year = term ? undefined : await identity?.getAcademicYear(schoolId, section.academicYearId, context);
  const first = (term ? term.beginDate : year?.startDate)?.slice(0, 10);
  const last = (term ? term.endDate : year?.endDate)?.slice(0, 10);
  if (!first || !last) refuse("The classroom's term has no start and end date, so a start date can't be set.", { beginDate });
  if (beginDate < first || beginDate > last) refuse(`The start date must fall between ${first} and ${last}.`, { beginDate, termStart: first, termEnd: last });

  const joined = (schoolEnrollment.entryDate ?? schoolEnrollment.enrollmentDate)?.slice(0, 10);
  if (joined && beginDate < joined) refuse(`The student joined the school on ${joined}.`, { beginDate, enrolledOn: joined });
}

/**
 * Whether this student already has attendance in this classroom, or marks in
 * its course, dated before `date`. Moving a start date past them would orphan them.
 */
export async function recordsBefore(
  ddb: DynamoDBClientService,
  client: Client,
  tenantId: string,
  section: CourseSection,
  studentId: string,
  date: string,
): Promise<'attendance' | 'marks' | null> {
  const all = <T>(index: 'GSI2', pk: string, prefix: string) =>
    queryEveryPage<T>(async (startKey, limit) => {
      const page = await ddb.queryGSI<T>(client, index, pk, prefix, 'begins_with', 'tenantId = :tid', { ':tid': tenantId }, undefined, limit, true, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  const before = (value: string | undefined) => !!value && value.slice(0, 10) < date;

  const marks = await all<{ sectionId?: string; date?: string }>('GSI2', `TENANT#${tenantId}#STUDENT#${studentId}`, 'SEC_ATTEND#');
  if (marks.some((m) => m.sectionId === section.sectionId && before(m.date))) return 'attendance';

  const grades = await all<{ courseId?: string; assignments?: { gradedAt?: string; dueDate?: string }[] }>('GSI2', studentId, `GRADE#${section.academicYearId}#`);
  if (grades.some((g) => g.courseId === section.courseId && g.assignments?.some((a) => before(a.dueDate ?? a.gradedAt)))) return 'marks';

  const scores = await all<{ examId: string; examCourseId: string; enteredAt?: string; isActive?: boolean }>('GSI2', `student#${studentId}`, `exam-score#${section.academicYearId}#`);
  for (const score of scores.filter((s) => s.isActive !== false)) {
    const paper = await ddb.getItem<{ courseId?: string; sittingDate?: string }>(client, tenantId, EntityKeyBuilder.examCourse(score.examId, score.examCourseId));
    if (paper?.courseId === section.courseId && before(paper?.sittingDate ?? score.enteredAt)) return 'marks';
  }
  return null;
}
