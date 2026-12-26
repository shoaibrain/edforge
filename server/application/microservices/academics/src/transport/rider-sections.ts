/**
 * The section letter of each rider ("Grade 8 B"): the letter of their register
 * classroom, else the one letter all their classrooms of that grade share.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { Student } from '../common/entities/student.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { gradeOf, sectionLetter } from '../sections/class-teachers';

export async function riderSectionLetters(
  dynamoDb: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
  students: ReadonlyMap<string, Student>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const grades = new Set([...students.values()].map((s) => s.currentGradeLevel).filter(Boolean));
  if (!grades.size) return out;
  const every = <T>(prefix: string): Promise<T[]> => queryEveryPage<T>(async (startKey, pageSize) => {
    const r = await dynamoDb.queryGSI<T>(client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), prefix, 'begins_with', undefined, undefined, undefined, pageSize, true, startKey);
    return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
  });
  const rooms = (await every<CourseSection>('SECTION#')).filter((s) =>
    (s.entityType ?? 'SECTION') === 'SECTION' && s.isActive !== false && !!s.gradeLevel && grades.has(s.gradeLevel));
  const registered = new Set(rooms.filter((r) => r.keepsDailyRegister).map((r) => r.gradeLevel));
  const read = rooms.filter((r) => r.keepsDailyRegister || !registered.has(r.gradeLevel));
  const letters = new Map<string, Set<string>>();
  await Promise.all(read.map(async (room) => {
    const grade = gradeOf(room, []);
    const letter = sectionLetter(room.sectionNumber ?? '', grade, room.courseName);
    if (!letter) return;
    for (const e of await every<{ studentId: string; isActive?: boolean }>(`SEC_ENROLL#${room.sectionId}#`)) {
      if (e.isActive === false || students.get(e.studentId)?.currentGradeLevel !== grade) continue;
      letters.set(e.studentId, (letters.get(e.studentId) ?? new Set()).add(letter));
    }
  }));
  for (const [studentId, found] of letters) if (found.size === 1) out.set(studentId, [...found][0]);
  return out;
}
