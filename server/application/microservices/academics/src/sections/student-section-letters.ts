import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { sectionLetter } from './class-teachers';

/**
 * The letter of each student's class: their register classroom's, else the
 * one letter all their classrooms of the year share.
 */
export async function studentSectionLetters(
  dynamo: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
  studentIds: readonly string[],
  academicYearId: string,
): Promise<Map<string, string>> {
  const letters = new Map<string, string>();
  if (!studentIds.length) return letters;
  const read = <T extends object>(prefix: string) => queryEveryPage<T>(async (startKey, limit) => {
    const page = await dynamo.queryGSI<T>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), prefix, 'begins_with',
      'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  });
  const [enrollments, sections] = await Promise.all([read<SectionEnrollment>('SEC_ENROLL#'), read<CourseSection>('SECTION#')]);
  const rooms = new Map(sections.map((s) => [s.sectionId, s]));
  for (const studentId of studentIds) {
    const own = enrollments
      .filter((e) => e.studentId === studentId && (!e.academicYearId || e.academicYearId === academicYearId))
      .map((e) => rooms.get(e.sectionId))
      .filter((s): s is CourseSection => !!s);
    const letterOf = (s: CourseSection) => (s.gradeLevel ? sectionLetter(s.sectionNumber ?? '', s.gradeLevel, s.courseName) : '');
    const register = own.find((s) => s.keepsDailyRegister === true);
    const found = new Set((register ? [register] : own).map(letterOf).filter(Boolean));
    if (found.size === 1) letters.set(studentId, [...found][0]);
  }
  return letters;
}
