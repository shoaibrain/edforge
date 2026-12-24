/**
 * Result-Batch Lambda Spec — Sprint A.4.3 Phase 3
 *
 * Covers:
 *   - Happy path: 2 enrollments × 2 ExamCourses + scores → 2 ResultCards written
 *   - isTerminal heuristic: examType='final' → true, examType='unit_test' → false
 *   - R42: studentId from Enrollment, NOT from ExamScore
 *   - Idempotent re-fire: ConditionalCheckFailed → skipped (NOT error)
 *   - Defensive: toStatus != 'closed' → early no-op return
 *   - Exam not found → throws
 *   - No default GradingPolicy → throws
 *
 * Mocks the AWS SDK DynamoDB client. The pure-function aggregation
 * (term-aggregation.ts) is exercised inline; its own spec lives in
 * `microservices/academics/src/results/term-aggregation.service.spec.ts`.
 */

import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  ConditionalCheckFailedException,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import { handler } from './handler';
import { deriveLetterForPercentage, resolveNotGradedLetter } from '../shared/term-aggregation';
import type { EventBridgeExamStatusTransitioned } from '../shared/types';

const ddbMock = mockClient(DynamoDBClient);

const TENANT = 'tenant-1';
const SCHOOL = '11111111-1111-1111-1111-111111111111';
const EXAM = '22222222-2222-2222-2222-222222222222';
const AY = '33333333-3333-3333-3333-333333333333';
const TERM = '44444444-4444-4444-4444-444444444444';

const PABSON_LETTERS = [
  { letter: 'A+', minPercentage: 90, maxPercentage: 100, gpaPoints: 4.0, isPassing: true },
  { letter: 'A', minPercentage: 80, maxPercentage: 89, gpaPoints: 3.6, isPassing: true },
  { letter: 'B', minPercentage: 60, maxPercentage: 79, gpaPoints: 2.8, isPassing: true },
  { letter: 'D', minPercentage: 32, maxPercentage: 59, gpaPoints: 1.6, isPassing: true },
  { letter: 'E', minPercentage: 0, maxPercentage: 31, gpaPoints: 0.8, isPassing: false },
  {
    letter: 'NG',
    minPercentage: 0,
    maxPercentage: 0,
    gpaPoints: 0,
    isPassing: false,
    isTerminalFail: true,
  },
];

function buildEvent(
  toStatus = 'closed',
): EventBridgeExamStatusTransitioned {
  return {
    source: 'edforge.academics-service',
    'detail-type': 'ExamStatusTransitioned',
    detail: {
      eventType: 'ExamStatusTransitioned',
      timestamp: '2026-06-01T12:00:00.000Z',
      tenantId: TENANT,
      examId: EXAM,
      schoolId: SCHOOL,
      fromStatus: 'in_progress',
      toStatus,
    },
  };
}

function setupHappyPath(
  examType: 'final' | 'unit_test' = 'final',
): void {
  // Exam row
  ddbMock.on(GetItemCommand).resolves({
    Item: marshall({
      examId: EXAM,
      schoolId: SCHOOL,
      academicYearId: AY,
      termId: TERM,
      examType,
      isActive: true,
    }),
  });

  // Order matters: ExamCourses (GSI2), ExamScores (GSI1 exam-score#), Enrollments (GSI1 ENROLLMENT#), Policy (GSI1 GRADEPOLICY#)
  ddbMock
    .on(QueryCommand)
    // ExamCourses
    .resolvesOnce({
      Items: [
        marshall({
          examCourseId: 'ec-1',
          courseId: 'c-math',
          academicSubject: 'mathematics',
          maxMarks: 100,
          creditHours: 1,
          isActive: true,
        }),
        marshall({
          examCourseId: 'ec-2',
          courseId: 'c-eng',
          academicSubject: 'english',
          maxMarks: 100,
          creditHours: 1,
          isActive: true,
        }),
      ],
    })
    // ExamScores
    .resolvesOnce({
      Items: [
        marshall({
          examCourseId: 'ec-1',
          enrollmentId: 'enroll-1',
          rawScore: 85,
          isActive: true,
        }),
        marshall({
          examCourseId: 'ec-2',
          enrollmentId: 'enroll-1',
          rawScore: 75,
          isActive: true,
        }),
        marshall({
          examCourseId: 'ec-1',
          enrollmentId: 'enroll-2',
          rawScore: 50,
          isActive: true,
        }),
        marshall({
          examCourseId: 'ec-2',
          enrollmentId: 'enroll-2',
          rawScore: 45,
          isActive: true,
        }),
      ],
    })
    // Enrollments — note: ExamScore.studentId='unknown' would be irrelevant;
    // Lambda resolves studentId from this Enrollment row (R42 mitigation).
    .resolvesOnce({
      Items: [
        marshall({
          enrollmentId: 'enroll-1',
          studentId: 'student-real-1',
          isActive: true,
        }),
        marshall({
          enrollmentId: 'enroll-2',
          studentId: 'student-real-2',
          isActive: true,
        }),
      ],
    })
    // GradingPolicy
    .resolvesOnce({
      Items: [
        marshall({
          policyId: 'policy-1',
          letterGrades: PABSON_LETTERS,
          isDefault: true,
          isActive: true,
        }),
      ],
    });

  ddbMock.on(TransactWriteItemsCommand).resolves({});
}

it('uses the numeric band for zero and reserves NG for an explicit terminal result', () => {
  const terminalFirst = [...PABSON_LETTERS].reverse();
  expect(deriveLetterForPercentage(0, terminalFirst).letter).toBe('E');
  expect(resolveNotGradedLetter(terminalFirst).letter).toBe('NG');
});

/** The paper-eligibility reads (course sections) and the existing-cards read answer empty unless a test says otherwise. */
function noRosters(): void {
  ddbMock.on(QueryCommand, { IndexName: 'GSI3' }).resolves({ Items: [] });
  for (const courseId of ['c-eng', 'c-math', 'c-old', 'c-opmath']) {
    ddbMock.on(QueryCommand, { ExpressionAttributeValues: { ':sk': { S: `SECTION#${courseId}#` } } }).resolves({ Items: [] });
  }
}

/** Runs the handler after the test's ordered mocks, so the key-matched roster stubs win (sinon picks the newest match). */
function run(event: EventBridgeExamStatusTransitioned) {
  noRosters();
  return handler(event, {} as any, () => {});
}

describe('result-batch-lambda', () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  it('happy path: 2 enrollments × 2 courses → 2 ResultCards written', async () => {
    setupHappyPath('final');
    const result = await run(buildEvent());
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    expect(result.cardsCreated).toBe(2);
    expect(result.cardsSkippedIdempotent).toBe(0);
    expect(result.chunksWritten).toBe(1);
    expect(result.enrollmentsAggregated).toBe(2);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
  });

  it('reads the selected default directly instead of waiting for the policy index', async () => {
    setupHappyPath('final');
    ddbMock.on(GetItemCommand, { Key: marshall({ tenantId: TENANT, entityKey: `GRADEPOLICYDEFAULT#${SCHOOL}` }) })
      .resolves({ Item: marshall({ policyId: 'selected' }) });
    ddbMock.on(GetItemCommand, {
      Key: marshall({ tenantId: TENANT, entityKey: `GRADEPOLICY#${SCHOOL}#selected` }),
      ConsistentRead: true,
    }).resolves({ Item: marshall({
      policyId: 'selected', isActive: true, isDefault: true, letterGrades: PABSON_LETTERS,
    }) });

    expect(await run(buildEvent())).toMatchObject({ cardsCreated: 2 });
    expect(ddbMock.commandCalls(QueryCommand).filter((c) => c.args[0].input.IndexName !== 'GSI3' && !String(c.args[0].input.ExpressionAttributeValues?.[':sk']?.S).startsWith('SECTION#'))).toHaveLength(3);
  });

  describe('per-exam grading policy (#1928)', () => {
    const examRow = (extra: object) => marshall({
      examId: EXAM, schoolId: SCHOOL, academicYearId: AY, termId: TERM, examType: 'final', isActive: true, ...extra,
    });
    const writtenPolicyIds = () => ddbMock.commandCalls(TransactWriteItemsCommand)
      .flatMap((c) => c.args[0].input.TransactItems ?? [])
      .map((t) => t.Put?.Item?.gradingPolicyId?.S);

    it('writes cards on the exam policy when it names an active one', async () => {
      setupHappyPath('final');
      ddbMock.on(GetItemCommand, { Key: marshall({ tenantId: TENANT, entityKey: `EXAM#${SCHOOL}#${EXAM}` }) })
        .resolves({ Item: examRow({ gradingPolicyId: 'own' }) });
      ddbMock.on(GetItemCommand, { Key: marshall({ tenantId: TENANT, entityKey: `GRADEPOLICY#${SCHOOL}#own` }), ConsistentRead: true })
        .resolves({ Item: marshall({ policyId: 'own', isActive: true, isDefault: false, letterGrades: PABSON_LETTERS }) });
      expect(await run(buildEvent())).toMatchObject({ cardsCreated: 2 });
      expect(writtenPolicyIds()).toEqual(['own', 'own']);
    });

    it('falls back to the school default when the exam policy is gone or inactive', async () => {
      setupHappyPath('final');
      ddbMock.on(GetItemCommand, { Key: marshall({ tenantId: TENANT, entityKey: `EXAM#${SCHOOL}#${EXAM}` }) })
        .resolves({ Item: examRow({ gradingPolicyId: 'own' }) });
      ddbMock.on(GetItemCommand, { Key: marshall({ tenantId: TENANT, entityKey: `GRADEPOLICY#${SCHOOL}#own` }), ConsistentRead: true })
        .resolves({ Item: marshall({ policyId: 'own', isActive: false, letterGrades: PABSON_LETTERS }) });
      expect(await run(buildEvent())).toMatchObject({ cardsCreated: 2 });
      expect(writtenPolicyIds()).toEqual(['policy-1', 'policy-1']);
    });

    it('an exam without a policy is unchanged (school default)', async () => {
      setupHappyPath('final');
      await run(buildEvent());
      expect(writtenPolicyIds()).toEqual(['policy-1', 'policy-1']);
    });
  });

  // Convention-lock: Enrollment GSI1 keys are UPPERCASE (pre-S3.2 legacy),
  // unlike every other entity in this Lambda (exam-score etc. are lowercase).
  // A reviewer "normalizing" this to lowercase silently returns 0 enrollments
  // → 0 ResultCards. This test fails loudly if the casing is changed.
  it('queries enrollments with UPPERCASE GSI1 keys (TENANT#/SCHOOL#/ENROLLMENT#)', async () => {
    setupHappyPath('final');
    await run(buildEvent());
    const enrollmentCall = ddbMock
      .commandCalls(QueryCommand)
      .map((c) => c.args[0]?.input)
      .find((i) => i?.ExpressionAttributeValues?.[':sk']?.S?.startsWith('ENROLLMENT#'));
    expect(enrollmentCall).toBeDefined();
    expect(enrollmentCall?.ExpressionAttributeValues?.[':pk']?.S).toBe(
      `TENANT#${TENANT}#SCHOOL#${SCHOOL}`,
    );
    expect(enrollmentCall?.ExpressionAttributeValues?.[':sk']?.S).toBe(`ENROLLMENT#${AY}#`);
  });

  it('R42: studentId on ResultCard is from Enrollment, not ExamScore', async () => {
    setupHappyPath('final');
    await run(buildEvent());
    const txn = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0]?.input;
    const items = (txn?.TransactItems ?? []).map((t) => t.Put?.Item);
    const studentIds = items
      .map((i) => i?.studentId?.S)
      .filter((v): v is string => !!v);
    expect(studentIds.sort()).toEqual(['student-real-1', 'student-real-2']);
    expect(studentIds).not.toContain('unknown');
  });

  it('isTerminal: examType=final → ResultCard.isTerminalExam = true', async () => {
    setupHappyPath('final');
    await run(buildEvent());
    const txn = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0]?.input;
    const items = (txn?.TransactItems ?? []).map((t) => t.Put?.Item);
    items.forEach((item) => {
      expect(item?.isTerminalExam?.BOOL).toBe(true);
    });
  });

  it('isTerminal: examType=unit_test → ResultCard.isTerminalExam = false', async () => {
    setupHappyPath('unit_test');
    await run(buildEvent());
    const txn = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0]?.input;
    const items = (txn?.TransactItems ?? []).map((t) => t.Put?.Item);
    items.forEach((item) => {
      expect(item?.isTerminalExam?.BOOL).toBe(false);
    });
  });

  it('TransactWrite includes attribute_not_exists guard for idempotency', async () => {
    setupHappyPath('final');
    await run(buildEvent());
    const txn = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0]?.input;
    const items = txn?.TransactItems ?? [];
    items.forEach((t) => {
      expect(t.Put?.ConditionExpression).toContain('attribute_not_exists');
    });
  });

  it('defensive: toStatus != closed → early return with 0 cards', async () => {
    const result = await run(buildEvent('in_progress'));
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    expect(result.cardsCreated).toBe(0);
    expect(result.chunksWritten).toBe(0);
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('Exam not found → throws', async () => {
    ddbMock.on(GetItemCommand).resolves({ Item: undefined });
    await expect(run(buildEvent())).rejects.toThrow(/Exam.*not found/);
  });

  it('Exam isActive=false → throws', async () => {
    ddbMock.on(GetItemCommand).resolves({
      Item: marshall({
        examId: EXAM,
        academicYearId: AY,
        termId: TERM,
        examType: 'final',
        isActive: false,
      }),
    });
    await expect(run(buildEvent())).rejects.toThrow(/inactive \(isActive=false\)/);
  });

  it('No default GradingPolicy → throws', async () => {
    ddbMock.on(GetItemCommand).resolves({
      Item: marshall({
        examId: EXAM,
        schoolId: SCHOOL,
        academicYearId: AY,
        termId: TERM,
        examType: 'final',
        isActive: true,
      }),
    });
    // ExamCourses
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [
          marshall({
            examCourseId: 'ec-1',
            courseId: 'c-math',
            academicSubject: 'mathematics',
            maxMarks: 100,
            isActive: true,
          }),
        ],
      })
      // ExamScores (empty)
      .resolvesOnce({ Items: [] })
      // Enrollments (single)
      .resolvesOnce({
        Items: [
          marshall({
            enrollmentId: 'enroll-1',
            studentId: 'student-1',
            isActive: true,
          }),
        ],
      })
      // GradingPolicy → EMPTY
      .resolvesOnce({ Items: [] });

    await expect(run(buildEvent())).rejects.toThrow(
      /No default GradingPolicy/,
    );
  });

  it('defensive: ExamCourse rows without isActive attribute treated as active (real prod shape)', async () => {
    // Mirror the actual academics service behavior: ExamCourse + ExamScore +
    // Enrollment rows in prod don't always carry isActive=true; field may be
    // undefined. Lambda must treat undefined as active (only explicit
    // isActive=false is soft-deleted). Verified via direct DDB query 2026-05-23
    // against dev-pabson-primary that ExamCourse rows have NO isActive attribute.
    ddbMock.on(GetItemCommand).resolves({
      Item: marshall({
        examId: EXAM,
        schoolId: SCHOOL,
        academicYearId: AY,
        termId: TERM,
        examType: 'final',
        isActive: true,
      }),
    });
    ddbMock
      .on(QueryCommand)
      // ExamCourses — NO isActive field
      .resolvesOnce({
        Items: [
          marshall({
            examCourseId: 'ec-1',
            courseId: 'c-math',
            academicSubject: 'mathematics',
            maxMarks: 100,
            creditHours: 1,
          }),
        ],
      })
      // ExamScores — NO isActive field
      .resolvesOnce({
        Items: [
          marshall({
            examCourseId: 'ec-1',
            enrollmentId: 'enroll-1',
            rawScore: 85,
          }),
        ],
      })
      // Enrollments — NO isActive field
      .resolvesOnce({
        Items: [
          marshall({
            enrollmentId: 'enroll-1',
            studentId: 'student-real-1',
          }),
        ],
      })
      // Policy
      .resolvesOnce({
        Items: [
          marshall({
            policyId: 'policy-1',
            policyName: 'Standard',
            minimumPassingGrade: 35,
            letterGrades: PABSON_LETTERS,
            isDefault: true,
            isActive: true,
          }),
        ],
      });
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const result = await run(buildEvent());
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    // Before the hotfix, this would be 0 (everything filtered out).
    // After the hotfix, the single ResultCard is generated.
    expect(result.cardsCreated).toBe(1);
    const written = unmarshall(ddbMock.commandCalls(TransactWriteItemsCommand)[0].args[0].input.TransactItems![0].Put!.Item!);
    expect(written).toMatchObject({ gradingPolicyId: 'policy-1', gradingPolicyName: 'Standard', minimumPassingGrade: 35 });
    expect(result.enrollmentsAggregated).toBe(1);
  });

  it('defensive: explicit isActive=false IS filtered out (soft-delete semantics preserved)', async () => {
    ddbMock.on(GetItemCommand).resolves({
      Item: marshall({
        examId: EXAM,
        schoolId: SCHOOL,
        academicYearId: AY,
        termId: TERM,
        examType: 'final',
        isActive: true,
      }),
    });
    ddbMock
      .on(QueryCommand)
      // ExamCourses — one active, one soft-deleted
      .resolvesOnce({
        Items: [
          marshall({
            examCourseId: 'ec-1',
            courseId: 'c-math',
            academicSubject: 'mathematics',
            maxMarks: 100,
            creditHours: 1,
            isActive: true,
          }),
          marshall({
            examCourseId: 'ec-deleted',
            courseId: 'c-old',
            academicSubject: 'science',
            maxMarks: 100,
            creditHours: 1,
            isActive: false, // explicit soft-delete
          }),
        ],
      })
      .resolvesOnce({ Items: [] })
      .resolvesOnce({
        Items: [
          marshall({
            enrollmentId: 'enroll-1',
            studentId: 'student-real-1',
            isActive: true,
          }),
        ],
      })
      .resolvesOnce({
        Items: [
          marshall({
            policyId: 'policy-1',
            letterGrades: PABSON_LETTERS,
            isDefault: true,
            isActive: true,
          }),
        ],
      });
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const result = await run(buildEvent());
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    // 1 card generated; only 1 ExamCourse used (the active one)
    expect(result.cardsCreated).toBe(1);
    // Verify the soft-deleted ExamCourse was excluded by checking the card's
    // courseScores has only 1 entry (not 2 — would-be NG for ec-deleted excluded)
    const txn = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0]?.input;
    const item = txn?.TransactItems?.[0]?.Put?.Item;
    const courseScores = item?.courseScores?.L ?? [];
    expect(courseScores).toHaveLength(1);
  });

  it('Idempotent re-fire: ConditionalCheckFailed → skipped, not error', async () => {
    setupHappyPath('final');
    // Override TransactWrite to throw on first call
    ddbMock
      .on(TransactWriteItemsCommand)
      .rejects(
        new ConditionalCheckFailedException({
          $metadata: {},
          message: 'The conditional request failed',
        }),
      );

    const result = await run(buildEvent());
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    expect(result.cardsCreated).toBe(0);
    expect(result.cardsSkippedIdempotent).toBe(2);
  });

  // ============================================================================
  // ELS.3 — exam.gradeLevels filter on enrollments
  // ============================================================================

  it('ELS.3: filters enrollments whose gradeLevel is not in exam.gradeLevels', async () => {
    // Exam scoped to Grade 2 only.
    ddbMock.on(GetItemCommand).resolves({
      Item: marshall({
        examId: EXAM,
        schoolId: SCHOOL,
        academicYearId: AY,
        termId: TERM,
        examType: 'final',
        isActive: true,
        gradeLevels: ['2'],
      }),
    });
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [
          marshall({
            examCourseId: 'ec-1',
            courseId: 'c-math',
            academicSubject: 'mathematics',
            maxMarks: 100,
            creditHours: 1,
            isActive: true,
          }),
        ],
      })
      .resolvesOnce({
        Items: [
          marshall({
            examCourseId: 'ec-1',
            enrollmentId: 'enroll-g2',
            rawScore: 85,
            isActive: true,
          }),
        ],
      })
      // 3 enrollments: one Grade 2 (in scope), one ECD (off-scope), one
      // missing gradeLevel (defensive — also dropped under ELS.3).
      .resolvesOnce({
        Items: [
          marshall({
            enrollmentId: 'enroll-g2',
            studentId: 'student-g2',
            gradeLevel: '2',
            isActive: true,
          }),
          marshall({
            enrollmentId: 'enroll-ecd',
            studentId: 'student-ecd',
            gradeLevel: 'ECD',
            isActive: true,
          }),
          marshall({
            enrollmentId: 'enroll-nogl',
            studentId: 'student-nogl',
            isActive: true,
          }),
        ],
      })
      .resolvesOnce({
        Items: [
          marshall({
            policyId: 'policy-1',
            letterGrades: PABSON_LETTERS,
            isDefault: true,
            isActive: true,
          }),
        ],
      });
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const result = await run(buildEvent());
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    // Only the Grade 2 enrollment generates a card.
    expect(result.cardsCreated).toBe(1);
    expect(result.enrollmentsAggregated).toBe(1);
    const txn = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0]?.input;
    const items = (txn?.TransactItems ?? []).map((t) => t.Put?.Item);
    const studentIds = items
      .map((i) => i?.studentId?.S)
      .filter((v): v is string => !!v);
    expect(studentIds).toEqual(['student-g2']);
  });

  it('ELS.3: grade-split exam ["9","10"] generates cards for both grades', async () => {
    ddbMock.on(GetItemCommand).resolves({
      Item: marshall({
        examId: EXAM,
        schoolId: SCHOOL,
        academicYearId: AY,
        termId: TERM,
        examType: 'final',
        isActive: true,
        gradeLevels: ['9', '10'],
      }),
    });
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [
          marshall({
            examCourseId: 'ec-1',
            courseId: 'c-opmath',
            academicSubject: 'optional_mathematics',
            maxMarks: 100,
            creditHours: 1,
            isActive: true,
          }),
        ],
      })
      .resolvesOnce({ Items: [] })
      .resolvesOnce({
        Items: [
          marshall({
            enrollmentId: 'enroll-g9',
            studentId: 'student-g9',
            gradeLevel: '9',
            isActive: true,
          }),
          marshall({
            enrollmentId: 'enroll-g10',
            studentId: 'student-g10',
            gradeLevel: '10',
            isActive: true,
          }),
          marshall({
            enrollmentId: 'enroll-g8',
            studentId: 'student-g8',
            gradeLevel: '8',
            isActive: true,
          }),
        ],
      })
      .resolvesOnce({
        Items: [
          marshall({
            policyId: 'policy-1',
            letterGrades: PABSON_LETTERS,
            isDefault: true,
            isActive: true,
          }),
        ],
      });
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const result = await run(buildEvent());
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    expect(result.cardsCreated).toBe(2);
    const txn = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0]?.input;
    const items = (txn?.TransactItems ?? []).map((t) => t.Put?.Item);
    const studentIds = items
      .map((i) => i?.studentId?.S)
      .filter((v): v is string => !!v)
      .sort();
    expect(studentIds).toEqual(['student-g10', 'student-g9']);
  });

  it('ELS.3 back-compat: legacy exam without gradeLevels generates cards for all enrollments', async () => {
    // Pre-ELS.1 exam row — no gradeLevels field. Until ELS.4 backfill runs,
    // the Lambda must preserve legacy behavior (no filter) so existing close
    // events don't suddenly produce empty rosters.
    setupHappyPath('final');
    const result = await run(buildEvent());
    expect(result).toBeDefined();
    if (!result) throw new Error('handler returned undefined');
    // Both enrollments from setupHappyPath fixture generate cards (no filter applied).
    expect(result.cardsCreated).toBe(2);
    expect(result.enrollmentsAggregated).toBe(2);
  });
});
