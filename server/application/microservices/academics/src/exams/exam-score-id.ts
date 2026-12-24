import { v5 as uuidv5 } from 'uuid';

const EXAM_SCORE_ID_NAMESPACE = uuidv5('edforge:exam-score', uuidv5.URL);

/** The id of the (examCourseId, enrollmentId) row written from B10 on. */
export function examScoreIdFor(examId: string, examCourseId: string, enrollmentId: string): string {
  return uuidv5(`${examId}#${examCourseId}#${enrollmentId}`, EXAM_SCORE_ID_NAMESPACE);
}
