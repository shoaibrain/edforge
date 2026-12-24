/**
 * Position, highest mark and class average as a card should show them: among
 * the student's own grade. Worked out from the exam's cards on every read, so
 * a card stored with a figure across all grades reads right without being
 * rewritten.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { ResultCard } from '../common/entities/result-card.entity';
import { applyCohortStats, type AggregatedEnrollmentRow } from './term-aggregation.service';

/** Each card's grade: the one it carries, else its enrollment's, read in one batch. */
async function gradesOf(db: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, cards: ResultCard[]) {
  const keyOf = (card: ResultCard) => EntityKeyBuilder.enrollment(card.schoolId, card.academicYearId, card.studentId);
  const keys = [...new Set(cards.filter((c) => !c.studentIdentity?.gradeLevel).map(keyOf))];
  const found = await db.batchGetItems<Enrollment>(client, keys.map((entityKey) => ({ tenantId, entityKey })));
  const enrolled = new Map(found.map((e) => [e.entityKey, e.gradeLevel]));
  return (card: ResultCard) => card.studentIdentity?.gradeLevel ?? enrolled.get(keyOf(card));
}

/** The exam's figures per enrollment. An enrollment carded twice counts once, by its newest card. */
async function examFigures(db: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, examId: string) {
  const stored = await queryEveryPage<ResultCard>(async (startKey, limit) => {
    const page = await db.queryGSI<ResultCard>(
      client, 'GSI3', `exam#${examId}`, 'result-card#', 'begins_with',
      'tenantId = :tenantId', { ':tenantId': tenantId }, undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  });
  const newest = new Map<string, ResultCard>();
  for (const card of stored) {
    if (card.isActive === false) continue;
    const held = newest.get(card.enrollmentId);
    if (!held || (card.createdAt ?? '') > (held.createdAt ?? '')) newest.set(card.enrollmentId, card);
  }
  const grades = new Map<string | undefined, AggregatedEnrollmentRow[]>();
  const rows = new Map<string, AggregatedEnrollmentRow>();
  const gradeOf = await gradesOf(db, client, tenantId, [...newest.values()]);
  for (const card of newest.values()) {
    const row = { ...card, classRank: null, courseScores: card.courseScores.map((s) => ({ ...s })) } as unknown as AggregatedEnrollmentRow;
    const grade = gradeOf(card);
    rows.set(card.enrollmentId, row);
    grades.set(grade, [...(grades.get(grade) ?? []), row]);
  }
  grades.forEach(applyCohortStats);
  return rows;
}

export async function withPositions(db: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, cards: ResultCard[]): Promise<ResultCard[]> {
  const exams = new Map<string, Awaited<ReturnType<typeof examFigures>>>();
  for (const examId of new Set(cards.map((c) => c.examId))) exams.set(examId, await examFigures(db, client, tenantId, examId));
  return cards.map((card) => {
    const row = exams.get(card.examId)!.get(card.enrollmentId);
    if (!row) return card;
    const figures = new Map(row.courseScores.map((s) => [s.examCourseId, s]));
    return {
      ...card,
      classRank: row.classRank ?? null,
      courseScores: card.courseScores.map((s) => ({
        ...s,
        highestInClass: figures.get(s.examCourseId)?.highestInClass ?? null,
        classAverage: figures.get(s.examCourseId)?.classAverage ?? null,
      })),
    };
  });
}
