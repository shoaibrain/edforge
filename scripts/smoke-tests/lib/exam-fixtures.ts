/**
 * Exam fixtures for the pilot exam suites under the current exam contracts:
 * the exam names `gradeLevels` in the school's own codes (ELS.1), and each
 * exam course is a course that teaches one of those grades (ELS.2). A school
 * whose courses carry other spellings (`06` against the school's `6`) gets
 * fresh courses with the school's codes, which the suite removes at the end.
 */
import type { AxiosInstance } from 'axios';
import { courseBody, coursesForExamGrades, schoolGrade, schoolGradesFor } from './academics-contracts';

export interface ExamFixture {
  gradeLevels: string[];
  courseIds: string[];
  createdCourseIds: string[];
}

export async function examCourseFixture(
  client: AxiosInstance,
  schoolId: string,
  count: number,
  runLabel: string,
  wantedGrades: string[] = [],
): Promise<ExamFixture> {
  const school = await client.get(`/schools/${schoolId}`);
  if (school.status !== 200) throw new Error(`pre-flight: GET /schools/{school} → ${school.status}`);
  const enabled: string[] = school.data?.enabledGradeLevels ?? [];
  const fromWanted = schoolGradesFor(enabled, wantedGrades);
  const gradeLevels = fromWanted.length ? [...new Set(fromWanted)] : [schoolGrade(enabled)];

  const list = await client.get(`/academics/courses?schoolId=${schoolId}&limit=100`);
  if (list.status !== 200) throw new Error(`pre-flight: GET /academics/courses → ${list.status}`);
  const courseIds = coursesForExamGrades(list.data?.items ?? [], gradeLevels).slice(0, count).map((c) => c.courseId);
  const createdCourseIds: string[] = [];
  for (let i = courseIds.length; i < count; i++) {
    const res = await client.post('/academics/courses', courseBody({ schoolId, runId: runLabel, grade: gradeLevels[0], suffix: String(i) }));
    if (res.status !== 201 && res.status !== 200) throw new Error(`pre-flight: POST /academics/courses → ${res.status}`);
    createdCourseIds.push(res.data.courseId);
    courseIds.push(res.data.courseId);
  }
  return { gradeLevels, courseIds, createdCourseIds };
}
