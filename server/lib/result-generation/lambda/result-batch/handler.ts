/**
 * Result-Batch Lambda — Sprint A.4.3 Phase 3
 *
 * Triggered by EventBridge rule on `ExamStatusTransitioned` events
 * where `detail.toStatus === 'closed'`. Generates one ResultCard row
 * per enrollment for the closed exam by:
 *   1. Reading the Exam row (academicYearId, termId, examType).
 *   2. Listing all ExamCourses for the exam (GSI2 PK `exam#{examId}`).
 *   3. Listing all ExamScores for the exam (GSI1 PK `tenant#{tid}#school#{schoolId}` + begins_with `exam-score#{examId}#`).
 *   4. Listing all Enrollments for the school+AY (GSI1 PK `TENANT#{tid}#SCHOOL#{schoolId}` + begins_with `ENROLLMENT#{ay}#`).
 *   5. Reading the default GradingPolicy for the school (GSI1 + isDefault filter).
 *   6. Calling `aggregateTermResults()` (pure function — local copy).
 *   7. Writing ResultCard rows chunked at 100 via TransactWriteItems
 *      with `attribute_not_exists(entityKey)` for idempotency.
 *
 * **R42 mitigation:** studentId is resolved from Enrollment by
 * enrollmentId in the aggregation, NOT from ExamScore.studentId (which
 * may be 'unknown' for bulk-written rows).
 *
 * **V1 isTerminal simplification:** `Exam.examType === 'final'` → terminal.
 * Per PABSON examPattern, 'final' is the last entry. For V1.5 when
 * non-PABSON archetypes become V1 supported, replace this with
 * `getArchetypeDefaults(archetype).examPattern.slice(-1)[0] === examType`.
 * Documented in §17.9 L9 forward signal.
 *
 * **Idempotency:** one card per exam and enrollment. The card id is derived
 * from them, so `attribute_not_exists` refuses a second write, and enrollments
 * that already have a card (including one written under a random id) are left
 * out. Safe re-invocation on the same exam.
 *
 * @see docs/pilot-greenlight/a4-phase-3-plan.md
 */

import { Handler } from 'aws-lambda';
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  ConditionalCheckFailedException,
  type AttributeValue,
  type TransactWriteItem,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { v5 as uuidv5 } from 'uuid';

import { deriveCourseRequirement } from '@aibrains/shared-types';

import {
  aggregateTermResults,
  buildPaperEligibility,
  type EligibilityCourse,
  type AggExam,
  type AggExamCourse,
  type AggExamScore,
  type AggEnrollment,
  type AggGradingPolicy,
  type AggregatedEnrollmentRow,
} from '../shared/term-aggregation';

import type {
  EventBridgeExamStatusTransitioned,
  ResultBatchLambdaResult,
} from '../shared/types';

// ============================================================================
// Module-level clients (warm across invocations)
// ============================================================================

const ddb = new DynamoDBClient({
  region: process.env.AWS_REGION ?? 'ap-south-1',
  maxAttempts: 3,
});

const ACADEMICS_TABLE = process.env.ACADEMICS_TABLE_NAME ?? 'edforge-academics-basic';

// ============================================================================
// Logging
// ============================================================================

function log(
  level: 'info' | 'warn' | 'error',
  msg: string,
  ctx: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({ level, msg, ...ctx });

  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
}

// ============================================================================
// Idempotent-DDB helpers
// ============================================================================

async function getItem<T>(tenantId: string, entityKey: string, consistent = false): Promise<T | null> {
  const result = await ddb.send(
    new GetItemCommand({
      TableName: ACADEMICS_TABLE,
      Key: marshall({ tenantId, entityKey }),
      ...(consistent && { ConsistentRead: true }),
    }),
  );
  return result.Item ? (unmarshall(result.Item) as T) : null;
}

type SavedGradingPolicy = AggGradingPolicy & { isDefault: boolean; isActive: boolean };

async function readDefaultPolicy(tenantId: string, schoolId: string): Promise<SavedGradingPolicy | undefined> {
  const key = `GRADEPOLICYDEFAULT#${schoolId}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const selection = await getItem<{ policyId: string }>(tenantId, key, true);
    if (!selection?.policyId) {
      const [legacy] = await queryAllPages<SavedGradingPolicy>({
        indexName: 'GSI1',
        pkName: 'gsi1pk',
        pkValue: `TENANT#${tenantId}#SCHOOL#${schoolId}`,
        skName: 'gsi1sk',
        skBeginsWith: 'GRADEPOLICY#',
        filterExpression: 'isDefault = :true AND isActive = :true',
        filterValues: { ':true': { BOOL: true } },
      });
      return legacy;
    }
    const policy = await getItem<SavedGradingPolicy>(tenantId, `GRADEPOLICY#${schoolId}#${selection.policyId}`, true);
    if (policy?.isDefault && policy.isActive) return policy;
  }
  throw new Error('Default grading policy changed while generating results');
}

/**
 * P1c — write the result-generation outcome back onto the Exam row so the FE
 * shows "results generated / failed" instead of leaving a closed exam in a
 * silent empty state (gap #2). Best-effort: a failure to write the status must
 * never mask the real generation result (success path) or swallow the real
 * error (failure path), so this catches + logs and never throws. Same-table
 * write — no new IAM. The `ResultGenerationFailed` domain event on the shared
 * bus is deferred to the notification epic (needs EventBridge PutEvents; §4.9).
 */
async function setExamGenerationStatus(
  tenantId: string,
  examEntityKey: string,
  status: 'generated' | 'failed',
  extra: { resultsGeneratedAt?: string; lastGenerationError?: string } = {},
): Promise<void> {
  const names: Record<string, string> = { '#rgs': 'resultGenerationStatus' };
  const values: Record<string, AttributeValue> = { ':rgs': { S: status } };
  const sets = ['#rgs = :rgs'];
  if (extra.resultsGeneratedAt) {
    names['#rga'] = 'resultsGeneratedAt';
    values[':rga'] = { S: extra.resultsGeneratedAt };
    sets.push('#rga = :rga');
  }
  if (extra.lastGenerationError) {
    names['#lge'] = 'lastGenerationError';
    values[':lge'] = { S: extra.lastGenerationError.slice(0, 2000) };
    sets.push('#lge = :lge');
  }
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: ACADEMICS_TABLE,
        Key: marshall({ tenantId, entityKey: examEntityKey }),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConditionExpression: 'attribute_exists(tenantId)',
      }),
    );
  } catch (err) {
    log('warn', 'result-batch-lambda: could not write resultGenerationStatus', {
      tenantId,
      entityKey: examEntityKey,
      status,
      error: (err as Error).message,
    });
  }
}

async function queryAllPages<T>(params: {
  indexName: string;
  pkName: string;
  pkValue: string;
  skName?: string;
  skBeginsWith?: string;
  filterExpression?: string;
  filterValues?: Record<string, AttributeValue>;
}): Promise<T[]> {
  const items: T[] = [];
  let exclusiveStartKey: Record<string, AttributeValue> | undefined;
  do {
    const expressionAttributeValues: Record<string, AttributeValue> = {
      ':pk': { S: params.pkValue },
      ...(params.filterValues ?? {}),
    };
    let keyConditionExpression = `${params.pkName} = :pk`;
    if (params.skName && params.skBeginsWith) {
      keyConditionExpression += ` AND begins_with(${params.skName}, :sk)`;
      expressionAttributeValues[':sk'] = { S: params.skBeginsWith };
    }
    const result = await ddb.send(
      new QueryCommand({
        TableName: ACADEMICS_TABLE,
        IndexName: params.indexName,
        KeyConditionExpression: keyConditionExpression,
        ExpressionAttributeValues: expressionAttributeValues,
        FilterExpression: params.filterExpression,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of result.Items ?? []) {
      items.push(unmarshall(item) as T);
    }
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

/**
 * B23 / D3 — each paper's Course row and the active members of that course's
 * sections this year, feeding `buildPaperEligibility`.
 */
async function readPaperEligibility(
  tenantId: string,
  schoolId: string,
  academicYearId: string,
  examCourses: AggExamCourse[],
  enrollments: Array<{ enrollmentId: string; studentId: string; gradeLevel?: string }>,
): Promise<(enrollmentId: string, examCourseId: string) => boolean> {
  const schoolPk = `TENANT#${tenantId}#SCHOOL#${schoolId}`;
  const courseIds = [...new Set(examCourses.map((ec) => ec.courseId).filter(Boolean))];
  const courses = new Map<string, EligibilityCourse>();
  const rosterByCourse = new Map<string, Set<string>>();
  await Promise.all(courseIds.map(async (courseId) => {
    const course = await getItem<{ gradeLevels?: string[]; requirement?: string; academicSubject?: string; courseType?: string }>(
      tenantId, `COURSE#${schoolId}#${courseId}`,
    );
    if (course) {
      courses.set(courseId, {
        courseId,
        gradeLevels: course.gradeLevels,
        requirement: course.requirement ?? deriveCourseRequirement(course),
      });
    }
    const sections = await queryAllPages<{ sectionId: string; academicYearId?: string; isActive?: boolean }>({
      indexName: 'GSI1',
      pkName: 'gsi1pk',
      pkValue: schoolPk,
      skName: 'gsi1sk',
      skBeginsWith: `SECTION#${courseId}#`,
    });
    const roster = new Set<string>();
    for (const section of sections.filter((x) => x.isActive !== false && x.academicYearId === academicYearId)) {
      const members = await queryAllPages<{ studentId: string; isActive?: boolean }>({
        indexName: 'GSI1',
        pkName: 'gsi1pk',
        pkValue: schoolPk,
        skName: 'gsi1sk',
        skBeginsWith: `SEC_ENROLL#${section.sectionId}#`,
      });
      for (const m of members) if (m.isActive !== false && m.studentId) roster.add(m.studentId);
    }
    rosterByCourse.set(courseId, roster);
  }));
  log('info', 'result-batch-lambda: paper eligibility resolved', {
    tenantId,
    schoolId,
    papers: examCourses.length,
    coursesFound: courses.size,
    rosteredCourses: [...rosterByCourse.values()].filter((r) => r.size > 0).length,
  });
  return buildPaperEligibility(
    examCourses,
    courses,
    rosterByCourse,
    new Map(enrollments.map((e) => [e.enrollmentId, e])),
  );
}

// ============================================================================
// V1 isTerminal heuristic
// ============================================================================

/**
 * V1 simplification per a4-phase-3-plan.md: examType === 'final' is
 * the PABSON terminal cadence. For V1.5 multi-archetype, replace with
 * archetypeDefaults lookup. Other archetypes (CBSE_IN, NAIS_US, GEMS_UAE)
 * are V1_DEFERRED per CLAUDE.md scope; safe to hardcode.
 */
function determineIsTerminal(examType: string): boolean {
  return examType === 'final';
}

// ============================================================================
// ResultCard entityKey + GSI builders (mirror academics src result-card.entity.ts)
// ============================================================================

function resultCardEntityKey(enrollmentId: string, cardId: string): string {
  return `RESULT_CARD#${enrollmentId}#${cardId}`;
}

function resultCardGsi1pk(tenantId: string, schoolId: string): string {
  return `tenant#${tenantId}#school#${schoolId}`;
}

function resultCardGsi1sk(
  academicYearId: string,
  termId: string,
  examId: string,
  enrollmentId: string,
): string {
  return `result-card#${academicYearId}#${termId}#${examId}#${enrollmentId}`;
}

function resultCardGsi2pk(enrollmentId: string): string {
  return `enrollment#${enrollmentId}`;
}

function resultCardGsi2sk(academicYearId: string, termId: string, examId: string): string {
  return `result-card#${academicYearId}#${termId}#${examId}`;
}

function resultCardGsi3pk(examId: string): string {
  return `exam#${examId}`;
}

function resultCardGsi3sk(enrollmentId: string): string {
  return `result-card#${enrollmentId}`;
}

// ============================================================================
// Build ResultCard DDB item from an aggregation row
// ============================================================================

const RESULT_CARD_ID_NAMESPACE = '6f1c2b9e-4d3a-4f7b-9a51-2c8e7d0b5a14';

function buildResultCardItem(
  tenantId: string,
  row: AggregatedEnrollmentRow,
  now: string,
  rule: { policyId: string; policyName?: string; minimumPassingGrade?: number },
): Record<string, AttributeValue> {
  const cardId = uuidv5(`${tenantId}/${row.examId}/${row.enrollmentId}`, RESULT_CARD_ID_NAMESPACE);
  return marshall(
    {
      tenantId,
      entityKey: resultCardEntityKey(row.enrollmentId, cardId),
      entityType: 'RESULT_CARD',
      cardId,
      enrollmentId: row.enrollmentId,
      examId: row.examId,
      termId: row.termId,
      academicYearId: row.academicYearId,
      schoolId: row.schoolId,
      studentId: row.studentId,
      studentIdentity: row.studentIdentity,
      courseScores: row.courseScores,
      totalScore: row.totalScore,
      totalMaxMarks: row.totalMaxMarks,
      termGpa: row.termGpa,
      overallGrade: row.overallGrade,
      percentage: row.percentage,
      division: row.division,
      result: row.result,
      gradingPolicyId: rule.policyId,
      gradingPolicyName: rule.policyName,
      minimumPassingGrade: rule.minimumPassingGrade,
      classRank: row.classRank ?? null,
      sectionRank: null,
      conduct: null,
      classTeacherRemark: null,
      status: 'draft',
      publishedAt: null,
      publishedBy: null,
      isTerminalExam: row.isTerminalExam,
      isActive: true,
      gsi1pk: resultCardGsi1pk(tenantId, row.schoolId),
      gsi1sk: resultCardGsi1sk(row.academicYearId, row.termId, row.examId, row.enrollmentId),
      gsi2pk: resultCardGsi2pk(row.enrollmentId),
      gsi2sk: resultCardGsi2sk(row.academicYearId, row.termId, row.examId),
      gsi3pk: resultCardGsi3pk(row.examId),
      gsi3sk: resultCardGsi3sk(row.enrollmentId),
      createdAt: now,
      createdBy: 'result-batch-lambda',
      updatedAt: now,
      updatedBy: 'result-batch-lambda',
      version: 1,
    },
    { removeUndefinedValues: true },
  );
}

/** A condition failed, so at least one card in the write already exists. */
function alreadyWritten(err: unknown): boolean {
  if (err instanceof ConditionalCheckFailedException) return true;
  const { name, CancellationReasons } = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return name === 'TransactionCanceledException'
    && !!CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed');
}

/**
 * Writes a chunk in one transaction. When some of it already exists the
 * transaction writes nothing, so the rest goes one card at a time. Any other
 * failure throws, and the event is retried.
 */
async function writeMissingCards(chunk: TransactWriteItem[]): Promise<number> {
  try {
    await ddb.send(new TransactWriteItemsCommand({ TransactItems: chunk }));
    return chunk.length;
  } catch (err) {
    if (!alreadyWritten(err)) throw err;
  }
  let written = 0;
  for (const item of chunk) {
    try {
      await ddb.send(new TransactWriteItemsCommand({ TransactItems: [item] }));
      written++;
    } catch (err) {
      if (!alreadyWritten(err)) throw err;
    }
  }
  return written;
}

// ============================================================================
// Handler
// ============================================================================

export const handler: Handler<EventBridgeExamStatusTransitioned, ResultBatchLambdaResult> =
  async (event) => {
    const start = Date.now();
    const detail = event.detail;

    if (detail.toStatus !== 'closed') {
      // Defensive — the EventBridge rule should already filter this.
      // Log + early return so partial misfires don't write half a card.
      log('warn', 'result-batch-lambda: invoked with toStatus != closed; skipping', {
        toStatus: detail.toStatus,
        examId: detail.examId,
      });
      return {
        examId: detail.examId,
        tenantId: detail.tenantId,
        schoolId: detail.schoolId,
        cardsCreated: 0,
        cardsSkippedIdempotent: 0,
        chunksWritten: 0,
        enrollmentsAggregated: 0,
        durationMs: Date.now() - start,
      };
    }

    const { tenantId, examId, schoolId } = detail;
    const logCtx = { tenantId, examId, schoolId };
    const examEntityKey = `EXAM#${schoolId}#${examId}`;
    log('info', 'result-batch-lambda: started', logCtx);

    try {
    // 1. Read Exam
    const exam = await getItem<{
      academicYearId: string;
      termId: string;
      examType: string;
      isActive: boolean;
      gradeLevels?: string[];
      gradingPolicyId?: string | null;
    }>(tenantId, examEntityKey);
    // Split the absent-vs-inactive guard so the log distinguishes a missing
    // row (table/key/credential mismatch) from a soft-deleted exam. The two
    // have completely different fixes; the old conflated message hid which.
    if (!exam) {
      log('error', 'result-batch-lambda: Exam row not found on GetItem', {
        ...logCtx,
        table: ACADEMICS_TABLE,
        entityKey: examEntityKey,
      });
      throw new Error(`Exam ${examId} not found (table=${ACADEMICS_TABLE} key=${examEntityKey})`);
    }
    if (exam.isActive === false) {
      log('error', 'result-batch-lambda: Exam is soft-deleted (isActive=false)', {
        ...logCtx,
        entityKey: examEntityKey,
      });
      throw new Error(`Exam ${examId} is inactive (isActive=false)`);
    }
    const { academicYearId, termId, examType, gradeLevels: examGradeLevels } = exam;
    // Defensive: missing context fields would silently produce empty
    // ResultCards (Enrollment query keyed on academicYearId wouldn't match).
    // Throw early with a clear message instead.
    if (!academicYearId || !termId || !examType) {
      log('error', 'result-batch-lambda: Exam row missing required fields', {
        ...logCtx,
        academicYearId,
        termId,
        examType,
      });
      throw new Error(
        `Exam ${examId} row missing required fields (academicYearId/termId/examType)`,
      );
    }
    const isTerminalExam = determineIsTerminal(examType);

    // 2. ExamCourses (GSI2 PK exam#{examId})
    const examCourses = await queryAllPages<{
      examCourseId: string;
      courseId: string;
      academicSubject?: string;
      subjectArea?: string;
      courseName?: string;
      maxMarks: number;
      passingMarks?: number;
      creditHours?: number;
      components?: AggExamCourse['components'];
      isActive: boolean;
    }>({
      indexName: 'GSI2',
      pkName: 'gsi2pk',
      pkValue: resultCardGsi3pk(examId),                  // 'exam#{examId}' — same shape as ResultCard GSI3
      skName: 'gsi2sk',
      skBeginsWith: 'course#',
    });
    // Defensive: academics service does NOT consistently write `isActive`
    // onto ExamCourse rows (verified 2026-05-23 against dev-pabson-primary
    // smoke). Treat `undefined` as active (the default). Soft-delete is
    // explicit `isActive: false`. Same pattern applied to ExamScore +
    // Enrollment filters below.
    const activeExamCourses: AggExamCourse[] = examCourses
      .filter((ec) => ec.isActive !== false)
      .map((ec) => {
        if (!ec.academicSubject && !ec.subjectArea) {
          // Data-integrity warning: ExamCourse denormalizes the Course subject
          // at write time (A.3.3 + P1a `subjectArea`). Missing BOTH means the
          // row predates the backfill or Course FK validation slipped. We pass
          // the values through unset (no 'unknown' sentinel); the renderer
          // falls back to courseName so the card stays meaningful.
          log('warn', 'result-batch-lambda: ExamCourse missing academicSubject + subjectArea', {
            ...logCtx,
            examCourseId: ec.examCourseId,
            courseId: ec.courseId,
          });
        }
        return {
          examCourseId: ec.examCourseId,
          courseId: ec.courseId,
          academicSubject: ec.academicSubject,
          subjectArea: ec.subjectArea,
          courseName: ec.courseName,
          maxMarks: ec.maxMarks,
          passingMarks: ec.passingMarks,
          creditHours: ec.creditHours,
          components: ec.components,
        };
      });

    // 3. ExamScores (GSI1 PK tenant#{tid}#school#{schoolId} + begins_with exam-score#{examId}#)
    const examScores = await queryAllPages<{
      examCourseId: string;
      enrollmentId: string;
      rawScore: number;
      componentScores?: Record<string, number>;
      notTaking?: boolean;
      isActive: boolean;
      updatedAt?: string;
      version?: number;
    }>({
      indexName: 'GSI1',
      pkName: 'gsi1pk',
      pkValue: resultCardGsi1pk(tenantId, schoolId),
      skName: 'gsi1sk',
      skBeginsWith: `exam-score#${examId}#`,
    });
    const activeExamScores: AggExamScore[] = examScores
      .filter((s) => s.isActive !== false)
      .map((s) => ({
        examCourseId: s.examCourseId,
        enrollmentId: s.enrollmentId,
        rawScore: s.rawScore,
        componentScores: s.componentScores,
        notTaking: s.notTaking,
        updatedAt: s.updatedAt,
        version: s.version,
      }));

    // 4. Enrollments (GSI1 PK TENANT#{tid}#SCHOOL#{schoolId} + begins_with ENROLLMENT#{ay}#)
    //    NOTE: Enrollment uses UPPERCASE legacy GSI keys (pre-S3.2 entities).
    const enrollmentRows = await queryAllPages<{
      enrollmentId: string;
      studentId: string;
      gradeLevel?: string;
      isActive: boolean;
    }>({
      indexName: 'GSI1',
      pkName: 'gsi1pk',
      pkValue: `TENANT#${tenantId}#SCHOOL#${schoolId}`,
      skName: 'gsi1sk',
      skBeginsWith: `ENROLLMENT#${academicYearId}#`,
    });
    // ELS.3 — grade-level filter (data-integrity fix). When the Exam carries
    // a non-empty gradeLevels[] scope, only enrollments at one of those grade
    // levels generate ResultCards. Without this filter, every active
    // enrollment in the academic year produces a card, including students
    // at out-of-scope grade levels (ECD kids given Grade 10 cards on a
    // Grade-10 final close). Legacy exams with absent/empty gradeLevels
    // degrade to the pre-ELS.3 "all active enrollments" behavior — ELS.4
    // backfill populates legacy rows with school.enabledGradeLevels so the
    // operational outcome stays equivalent for already-deployed data.
    const scopedEnrollments =
      Array.isArray(examGradeLevels) && examGradeLevels.length > 0
        ? (() => {
            const allowed = new Set(examGradeLevels);
            return enrollmentRows.filter(
              (e) => e.gradeLevel !== undefined && allowed.has(e.gradeLevel),
            );
          })()
        : enrollmentRows;
    const activeEnrollments = scopedEnrollments.filter((e) => e.isActive !== false);
    log('info', 'result-batch-lambda: enrollment grade-level scoping applied', {
      ...logCtx,
      examGradeLevels: examGradeLevels ?? null,
      preFilterEnrollments: enrollmentRows.length,
      postFilterEnrollments: activeEnrollments.length,
    });

    // RC-UX.1: resolve a frozen student-identity snapshot per enrollment. Student
    // lives in the academics table (SK STUDENT#{id}) which this Lambda already
    // reads — no cross-table access / IAM grant needed. Captured at issuance so a
    // published card reads as printed even after later transfers / name fixes.
    const uniqueStudentIds = [...new Set(activeEnrollments.map((e) => e.studentId))];
    const studentById = new Map<
      string,
      { firstName: string; lastName: string; preferredName?: string; photoUrl?: string; emisStudentId?: string }
    >();
    await Promise.all(
      uniqueStudentIds.map(async (sid) => {
        const s = await getItem<{
          firstName: string;
          lastName: string;
          preferredName?: string;
          photoUrl?: string;
          emisStudentId?: string;
        }>(tenantId, `STUDENT#${sid}`);
        // Only snapshot when the name is real — a blank legalName would fail the
        // response schema's z.string().min(1); a missing name → no snapshot.
        if (s && s.firstName?.trim() && s.lastName?.trim()) studentById.set(sid, s);
      }),
    );

    const enrollments = new Map<string, AggEnrollment>();
    for (const e of activeEnrollments) {
      const s = studentById.get(e.studentId);
      enrollments.set(e.enrollmentId, {
        enrollmentId: e.enrollmentId,
        studentId: e.studentId,
        gradeLevel: e.gradeLevel,
        studentIdentity: s
          ? {
              legalName: `${s.firstName} ${s.lastName}`.trim(),
              preferredName: s.preferredName,
              gradeLevel: e.gradeLevel,
              emisStudentId: s.emisStudentId,
              photoUrl: s.photoUrl,
            }
          : undefined,
      });
    }

    // The selector is written atomically with the flags. Older schools still
    // have their active default indexed by name until their first switch.
    // #1928 — the exam's own policy when it names an active one, else the default.
    let examPolicy: SavedGradingPolicy | undefined;
    if (exam.gradingPolicyId) {
      const own = await getItem<SavedGradingPolicy>(tenantId, `GRADEPOLICY#${schoolId}#${exam.gradingPolicyId}`, true);
      if (own && own.isActive !== false) examPolicy = own;
      else log('warn', 'result-batch-lambda: exam grading policy missing or inactive, using the school default', { ...logCtx, gradingPolicyId: exam.gradingPolicyId });
    }
    const defaultPolicy = examPolicy ?? (await readDefaultPolicy(tenantId, schoolId));
    if (!defaultPolicy) {
      log('error', 'result-batch-lambda: no default GradingPolicy for school', logCtx);
      throw new Error(`No default GradingPolicy for school ${schoolId}`);
    }

    const isEligible = await readPaperEligibility(tenantId, schoolId, academicYearId, activeExamCourses, activeEnrollments);

    // 6. Aggregate (pure function)
    // Defensive: `letterGrades` can be undefined on legacy GradingPolicy
    // rows seeded before D.1.1 (the entity field was added then; pre-D.1.1
    // rows have only `gradingScale`). API mapper synthesizes `?? []`; we
    // mirror that here so the aggregation function gets a definite array.
    // The aggregation itself throws if the array is empty.
    const aggregated = aggregateTermResults({
      exam: { examId, schoolId, termId, academicYearId } as AggExam,
      examCourses: activeExamCourses,
      examScores: activeExamScores,
      enrollments,
      gradingPolicy: {
        policyId: defaultPolicy.policyId,
        letterGrades: defaultPolicy.letterGrades ?? [],
        schemeType: defaultPolicy.schemeType,
        divisions: defaultPolicy.divisions,
      },
      isTerminalExam,
      isEligible,
    });

    log('info', 'result-batch-lambda: aggregation complete', {
      ...logCtx,
      enrollmentsAggregated: aggregated.perEnrollment.length,
      examCoursesUsed: activeExamCourses.length,
      examScoresUsed: activeExamScores.length,
      isTerminalExam,
    });

    // 7. Write ResultCard rows chunked at 100 (DDB TransactWriteItems limit)
    const carded = new Set(
      (await queryAllPages<{ enrollmentId: string }>({
        indexName: 'GSI3',
        pkName: 'gsi3pk',
        pkValue: resultCardGsi3pk(examId),
        skName: 'gsi3sk',
        skBeginsWith: 'result-card#',
        filterExpression: 'tenantId = :tenantId',
        filterValues: { ':tenantId': { S: tenantId } },
      })).map((card) => card.enrollmentId),
    );
    const now = new Date().toISOString();
    const allWrites: TransactWriteItem[] = aggregated.perEnrollment
      .filter((row) => !carded.has(row.enrollmentId))
      .map((row) => ({
        Put: {
          TableName: ACADEMICS_TABLE,
          Item: buildResultCardItem(tenantId, row, now, defaultPolicy),
          ConditionExpression:
            'attribute_not_exists(tenantId) AND attribute_not_exists(entityKey)',
        },
      }));

    let cardsCreated = 0;
    let cardsSkippedIdempotent = aggregated.perEnrollment.length - allWrites.length;
    let chunksWritten = 0;

    for (let i = 0; i < allWrites.length; i += 100) {
      const chunk = allWrites.slice(i, i + 100);
      try {
        const written = await writeMissingCards(chunk);
        cardsCreated += written;
        cardsSkippedIdempotent += chunk.length - written;
        if (written > 0) chunksWritten++;
      } catch (err) {
        log('error', 'result-batch-lambda: chunk write failed', {
          ...logCtx,
          chunkIndex: Math.floor(i / 100),
          error: (err as Error).message,
        });
        throw err;
      }
    }

    // P1c — flip the exam from `pending` to `generated` so the FE stops showing
    // "results pending" and renders the cards.
    await setExamGenerationStatus(tenantId, examEntityKey, 'generated', {
      resultsGeneratedAt: now,
    });

    const result: ResultBatchLambdaResult = {
      examId,
      tenantId,
      schoolId,
      cardsCreated,
      cardsSkippedIdempotent,
      chunksWritten,
      enrollmentsAggregated: aggregated.perEnrollment.length,
      durationMs: Date.now() - start,
    };
    log('info', 'result-batch-lambda: complete', result);
    return result;
    } catch (err) {
      // P1c — record the failure on the Exam so a closed exam never sits in a
      // silent empty state (gap #2). Best-effort write, then re-throw to keep
      // the existing DLQ dead-letter behavior intact.
      await setExamGenerationStatus(tenantId, examEntityKey, 'failed', {
        lastGenerationError: (err as Error).message,
      });
      throw err;
    }
  };
