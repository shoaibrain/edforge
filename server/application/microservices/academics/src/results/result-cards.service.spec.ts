/**
 * ResultCardsService Spec — Sprint A.4.4 + A.4.5
 *
 * Covers:
 *   - GET single + LIST filter routing (GSI3 by exam vs GSI2 by enrollment vs GSI1 by school)
 *   - PATCH conduct / remark: happy path + RESULT_LOCKED on published
 *   - PATCH publish: draft → published + isTerminal pass-through to event
 *   - Re-publish → 409 RESULT_ALREADY_PUBLISHED (NOT 200 no-op)
 *   - 404 ENROLLMENT_ID_REQUIRED behavior at controller layer is covered there
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { ResultCardsService } from './result-cards.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { EnrollmentTransitionHandlerService } from '../enrollment/enrollment-transition-handler.service';
import { ResultCard } from '../common/entities/result-card.entity';
import type { ResultCardCourseScore } from '../common/entities/result-card.entity';
import { RequestContext } from '../common/entities/base.entity';

const mockDynamo = {
  getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
  getItem: jest.fn(),
  putItem: jest.fn(),
  queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  batchGetItems: jest.fn().mockResolvedValue([]),
};

const mockEvents = {
  publishResultCardUpdated: jest.fn().mockResolvedValue(undefined),
  publishResultPublished: jest.fn().mockResolvedValue(undefined),
};

// Sprint D.2.9 — ResultCardsService injects this synchronously and calls
// `handleResultPublished` from the publish path. Mock keeps the constructor
// resolvable + lets us assert the dispatch happens for terminal exams.
const mockTransitionHandler = {
  handleResultPublished: jest.fn().mockResolvedValue(null),
};

function buildCard(overrides: Partial<ResultCard> = {}): ResultCard {
  const courseScores: ResultCardCourseScore[] = [
    {
      courseId: 'c-1',
      examCourseId: 'ec-1',
      academicSubject: 'mathematics',
      rawScore: 85,
      maxMarks: 100,
      grade: 'A',
      gpa: 3.6,
      isPassing: true,
    },
  ];
  return {
    tenantId: 'tenant-1',
    entityKey: 'RESULT_CARD#enroll-1#card-1',
    entityType: 'RESULT_CARD',
    cardId: 'card-1',
    enrollmentId: 'enroll-1',
    examId: 'exam-1',
    termId: 'term-1',
    academicYearId: 'ay-1',
    schoolId: 'school-1',
    studentId: 'student-real-1',
    courseScores,
    totalScore: 85,
    totalMaxMarks: 100,
    termGpa: 3.6,
    overallGrade: 'A',
    classRank: null,
    sectionRank: null,
    conduct: null,
    classTeacherRemark: null,
    status: 'draft',
    publishedAt: null,
    publishedBy: null,
    isTerminalExam: false,
    isActive: true,
    gsi1pk: 'tenant#tenant-1#school#school-1',
    gsi1sk: 'result-card#ay-1#term-1#exam-1#enroll-1',
    gsi2pk: 'enrollment#enroll-1',
    gsi2sk: 'result-card#ay-1#term-1#exam-1',
    gsi3pk: 'exam#exam-1',
    gsi3sk: 'result-card#enroll-1',
    createdAt: '2026-06-01T00:00:00.000Z',
    createdBy: 'lambda',
    updatedAt: '2026-06-01T00:00:00.000Z',
    updatedBy: 'lambda',
    version: 1,
    ...overrides,
  };
}

const ctx: RequestContext = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  email: 'u@example.com',
  role: 'teacher',
  jwtToken: 'jwt',
};

describe('ResultCardsService', () => {
  let service: ResultCardsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        ResultCardsService,
        { provide: DynamoDBClientService, useValue: mockDynamo },
        { provide: AcademicsEventsService, useValue: mockEvents },
        // Sprint D.2.9 wiring — synchronous DI subscriber.
        { provide: EnrollmentTransitionHandlerService, useValue: mockTransitionHandler },
      ],
    }).compile();
    service = moduleRef.get(ResultCardsService);
  });

  // ============================================
  // GET single
  // ============================================

  describe('getResultCard', () => {
    it('returns the card DTO when found and active', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard());
      const result = await service.getResultCard('card-1', 'enroll-1', ctx, 'school-1');
      expect(result.cardId).toBe('card-1');
      expect(result.studentId).toBe('student-real-1');
      // R42: must NOT be 'unknown'
      expect(result.studentId).not.toBe('unknown');
    });

    it('throws 404 RESULT_CARD_NOT_FOUND when missing', async () => {
      mockDynamo.getItem.mockResolvedValue(null);
      await expect(service.getResultCard('card-x', 'enroll-x', ctx)).rejects.toThrow(NotFoundException);
    });

    it('throws 404 when isActive=false (soft-deleted)', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard({ isActive: false }));
      await expect(service.getResultCard('card-1', 'enroll-1', ctx)).rejects.toThrow(NotFoundException);
    });

    it('reads another school\'s card as missing', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard());
      await expect(service.getResultCard('card-1', 'enroll-1', ctx, 'school-2')).rejects.toThrow(NotFoundException);
    });

    it('reads as missing when a caller who is not a tenant admin names no school', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard());
      await expect(service.getResultCard('card-1', 'enroll-1', ctx)).rejects.toThrow(NotFoundException);
    });

    it('lets a tenant admin read without naming a school', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard());
      await expect(service.getResultCard('card-1', 'enroll-1', { ...ctx, role: 'TenantAdmin' })).resolves.toMatchObject({ cardId: 'card-1' });
    });
  });

  // ============================================
  // LIST filter routing
  // ============================================

  describe('listResultCards filter routing', () => {
    beforeEach(() => {
      mockDynamo.queryGSI.mockResolvedValue({ items: [], lastEvaluatedKey: undefined, hasMore: false });
    });

    it('routes examId-filter via GSI3', async () => {
      await service.listResultCards({ examId: 'exam-1' } as any, ctx);
      expect(mockDynamo.queryGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI3',
        'exam#exam-1',
        'result-card#',
        'begins_with',
        'tenantId = :tenantId',
        { ':tenantId': 'tenant-1' },
        undefined,
        50,
        true,
        undefined,
      );
    });

    it('routes enrollmentId-only filter via GSI2', async () => {
      await service.listResultCards({ enrollmentId: 'enroll-1' } as any, ctx);
      expect(mockDynamo.queryGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI2',
        'enrollment#enroll-1',
        'result-card#',
        'begins_with',
        'tenantId = :tenantId',
        { ':tenantId': 'tenant-1' },
        undefined,
        50,
        true,
        undefined,
      );
    });

    it('routes schoolId-only filter via GSI1', async () => {
      await service.listResultCards({ schoolId: 'school-1' } as any, ctx);
      expect(mockDynamo.queryGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        'tenant#tenant-1#school#school-1',
        'result-card#',
        'begins_with',
        'schoolId = :schoolId',
        { ':schoolId': 'school-1' },
        undefined,
        50,
        true,
        undefined,
      );
    });

    it('rejects when no schoolId/examId/enrollmentId is provided', async () => {
      await expect(service.listResultCards({} as any, ctx)).rejects.toThrow(BadRequestException);
    });

    it('combines secondary filters into FilterExpression', async () => {
      await service.listResultCards(
        {
          examId: 'exam-1',
          status: 'published',
          isTerminalExam: true,
        } as any,
        ctx,
      );
      const call = mockDynamo.queryGSI.mock.calls[0];
      expect(call[5]).toMatch(/#status = :status/);
      expect(call[5]).toMatch(/isTerminalExam = :isTerminalExam/);
      expect(call[6]).toMatchObject({ ':status': 'published', ':isTerminalExam': true });
    });

    it('filters out soft-deleted (isActive=false) results from response', async () => {
      mockDynamo.queryGSI.mockResolvedValue({
        items: [buildCard({ cardId: 'a', isActive: true }), buildCard({ cardId: 'b', isActive: false })],
        hasMore: false,
      });
      const out = await service.listResultCards({ examId: 'exam-1' } as any, ctx);
      expect(out.items.map((c) => c.cardId)).toEqual(['a']);
    });
  });

  // ============================================
  // LIST one student's cards (a principal's path)
  // ============================================

  describe('listResultCards by student', () => {
    type Row = Record<string, unknown>;

    /** One index partition as DynamoDB reads it: `Limit` rows are examined first, then the filter drops. */
    function serve(cards: ResultCard[], enrollments: Array<{ studentId: string; enrollmentId: string; schoolId: string }>) {
      mockDynamo.queryGSI.mockImplementation(
        async (
          _client: unknown, index: string, pk: string, _sk: string, _op: string,
          filter?: string, values: Row = {}, names: Record<string, string> = {}, limit = 1000, _forward = true, startKey?: { at: number },
        ) => {
          const partition: Row[] = index === 'GSI2' && !pk.startsWith('enrollment#')
            ? enrollments.filter((e) => e.studentId === pk).map((e) => ({ ...e, tenantId: 'tenant-1' }))
            : (cards as unknown as Row[]).filter((c) => c[`${index.toLowerCase()}pk`] === pk);
          const from = startKey?.at ?? 0;
          const read = partition.slice(from, from + limit);
          const terms = (filter ?? '').replace(/[()]/g, '').split(' AND ').filter(Boolean).map((t) => t.split(' = '));
          const items = read.filter((row) => terms.every(([name, value]) => row[names[name!] ?? name!] === values[value!]));
          const at = from + read.length;
          const more = at < partition.length;
          return { items, hasMore: more, lastEvaluatedKey: more ? Buffer.from(JSON.stringify({ at })).toString('base64') : undefined };
        },
      );
    }

    function card(n: number, studentId: string, overrides: Partial<ResultCard> = {}): ResultCard {
      const enrollmentId = overrides.enrollmentId ?? `enroll-${studentId}`;
      const examId = overrides.examId ?? 'exam-1';
      return buildCard({
        cardId: `card-${n}`,
        entityKey: `RESULT_CARD#${enrollmentId}#card-${n}`,
        studentId,
        enrollmentId,
        examId,
        gsi1sk: `result-card#ay-1#term-1#${examId}#${enrollmentId}`,
        gsi2pk: `enrollment#${enrollmentId}`,
        gsi3pk: `exam#${examId}`,
        ...overrides,
      });
    }

    const others = Array.from({ length: 120 }, (_, i) => card(i, `student-${i}`));
    const enrolled = [{ studentId: 'student-late', enrollmentId: 'enroll-student-late', schoolId: 'school-1' }];
    const principal = { ...ctx, role: 'Principal' } as RequestContext;

    it('returns the card of a student who sorts past the first page of the school', async () => {
      serve([...others, card(500, 'student-late')], enrolled);
      const out = await service.listResultCards({ schoolId: 'school-1', studentId: 'student-late' } as any, principal);
      expect(out.items.map((c) => c.cardId)).toEqual(['card-500']);
      expect(out.hasMore).toBe(false);
    });

    it('keeps to the named school, the live cards and the other filters', async () => {
      serve(
        [
          card(1, 'student-late'),
          card(2, 'student-late', { examId: 'exam-2', status: 'published' }),
          card(3, 'student-late', { examId: 'exam-3', isActive: false }),
          card(4, 'student-late', { examId: 'exam-4', schoolId: 'school-2', gsi1pk: 'tenant#tenant-1#school#school-2' }),
          card(5, 'student-late', { examId: 'exam-5', tenantId: 'tenant-2' }),
          card(6, 'student-1'),
        ],
        enrolled,
      );
      const all = await service.listResultCards({ schoolId: 'school-1', studentId: 'student-late' } as any, principal);
      expect(all.items.map((c) => c.cardId)).toEqual(['card-1', 'card-2']);
      const published = await service.listResultCards({ schoolId: 'school-1', studentId: 'student-late', status: 'published' } as any, principal);
      expect(published.items.map((c) => c.cardId)).toEqual(['card-2']);
      const oneExam = await service.listResultCards({ schoolId: 'school-1', studentId: 'student-late', examId: 'exam-2' } as any, principal);
      expect(oneExam.items.map((c) => c.cardId)).toEqual(['card-2']);
    });

    it('answers nothing for a student with no enrollment at the school', async () => {
      serve([card(1, 'student-late')], [{ studentId: 'student-late', enrollmentId: 'enroll-student-late', schoolId: 'school-2' }]);
      const out = await service.listResultCards({ schoolId: 'school-1', studentId: 'student-late' } as any, principal);
      expect(out.items).toEqual([]);
    });

    it('pages the student\'s cards by limit and cursor', async () => {
      serve([1, 2, 3].map((n) => card(n, 'student-late', { examId: `exam-${n}` })), enrolled);
      const filter = { schoolId: 'school-1', studentId: 'student-late' } as any;
      const first = await service.listResultCards(filter, principal, 2);
      expect(first.items.map((c) => c.cardId)).toEqual(['card-1', 'card-2']);
      expect(first.hasMore).toBe(true);
      const second = await service.listResultCards(filter, principal, 2, first.lastEvaluatedKey);
      expect(second.items.map((c) => c.cardId)).toEqual(['card-3']);
      expect(second.hasMore).toBe(false);
      expect(second.lastEvaluatedKey).toBeUndefined();
    });
  });

  // ============================================
  // PATCH conduct
  // ============================================

  describe('updateConduct', () => {
    it('updates conduct + audits + emits event', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard());
      mockDynamo.putItem.mockResolvedValue(undefined);

      const result = await service.updateConduct(
        'card-1',
        'enroll-1',
        { conduct: 'Excellent' },
        ctx,
        'school-1',
      );

      expect(result.conduct).toBe('Excellent');
      expect(mockDynamo.putItem).toHaveBeenCalled();
      expect(mockEvents.publishResultCardUpdated).toHaveBeenCalledWith(
        'tenant-1',
        'card-1',
        'enroll-1',
        'school-1',
        'exam-1',
        ['conduct'],
      );
    });

    it('rejects 409 RESULT_LOCKED on published card', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard({ status: 'published' }));
      await expect(
        service.updateConduct('card-1', 'enroll-1', { conduct: 'X' }, ctx, 'school-1'),
      ).rejects.toThrow(ConflictException);
    });

    it('rejects 404 on missing card', async () => {
      mockDynamo.getItem.mockResolvedValue(null);
      await expect(
        service.updateConduct('card-x', 'enroll-x', { conduct: 'X' }, ctx, 'school-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ============================================
  // PATCH remark
  // ============================================

  describe('updateRemark', () => {
    it('updates remark + audits + emits event', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard());
      mockDynamo.putItem.mockResolvedValue(undefined);

      const result = await service.updateRemark(
        'card-1',
        'enroll-1',
        { classTeacherRemark: 'Great improvement' },
        ctx,
        'school-1',
      );

      expect(result.classTeacherRemark).toBe('Great improvement');
      expect(mockEvents.publishResultCardUpdated).toHaveBeenCalledWith(
        'tenant-1',
        'card-1',
        'enroll-1',
        'school-1',
        'exam-1',
        ['classTeacherRemark'],
      );
    });

    it('rejects 409 RESULT_LOCKED on published card', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard({ status: 'published' }));
      await expect(
        service.updateRemark('card-1', 'enroll-1', { classTeacherRemark: 'X' }, ctx, 'school-1'),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ============================================
  // PATCH publish (state machine)
  // ============================================

  describe('publishResultCard', () => {
    it('flips draft → published + sets publishedAt/By + emits result.published + dispatches D.2.9 transition handler', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard({ status: 'draft' }));
      mockDynamo.putItem.mockResolvedValue(undefined);

      const result = await service.publishResultCard('card-1', 'enroll-1', {}, ctx, undefined, 'school-1');

      expect(result.status).toBe('published');
      expect(result.publishedAt).toBeDefined();
      expect(result.publishedBy).toBe('user-1');
      expect(mockEvents.publishResultPublished).toHaveBeenCalledWith(
        'tenant-1',
        'card-1',
        'enroll-1',
        'school-1',
        'term-1',
        'exam-1',
        false,                                  // isTerminalExam from entity
        expect.any(String),                     // publishedAt timestamp
        undefined,                              // notes (absent)
      );
      // D.2.9 — synchronous in-process subscriber MUST be invoked from the
      // publish path with the entity's fields. Non-terminal here
      // (isTerminal=false) — handler early-returns, but the dispatch
      // itself still happens so the publish path is wired.
      expect(mockTransitionHandler.handleResultPublished).toHaveBeenCalledTimes(1);
      expect(mockTransitionHandler.handleResultPublished).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        cardId: 'card-1',
        enrollmentId: 'enroll-1',
        schoolId: 'school-1',
        termId: 'term-1',
        examId: 'exam-1',
        isTerminal: false,
      });
    });

    it('forwards isTerminalExam=true to event for C.9.5 cross-year handoff + transition handler sees isTerminal=true', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard({ status: 'draft', isTerminalExam: true }));
      mockDynamo.putItem.mockResolvedValue(undefined);

      await service.publishResultCard('card-1', 'enroll-1', {}, ctx, undefined, 'school-1');

      expect(mockEvents.publishResultPublished).toHaveBeenCalledWith(
        'tenant-1',
        'card-1',
        'enroll-1',
        'school-1',
        'term-1',
        'exam-1',
        true,                                   // <-- the assertion
        expect.any(String),
        undefined,
      );
      // D.2.9 — terminal flag must propagate to the handler so it knows
      // to trigger the cross-year flip downstream.
      expect(mockTransitionHandler.handleResultPublished).toHaveBeenCalledTimes(1);
      expect(mockTransitionHandler.handleResultPublished).toHaveBeenCalledWith(
        expect.objectContaining({ isTerminal: true, cardId: 'card-1' }),
      );
    });

    it('forwards optional notes through to event audit trail', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard({ status: 'draft' }));
      mockDynamo.putItem.mockResolvedValue(undefined);

      await service.publishResultCard(
        'card-1',
        'enroll-1',
        { notes: 'Approved by principal' },
        ctx,
        undefined,
        'school-1',
      );

      const call = mockEvents.publishResultPublished.mock.calls[0];
      expect(call[8]).toBe('Approved by principal');
    });

    it('rejects 409 RESULT_ALREADY_PUBLISHED on re-publish (NOT 200 no-op)', async () => {
      mockDynamo.getItem.mockResolvedValue(buildCard({ status: 'published' }));
      await expect(
        service.publishResultCard('card-1', 'enroll-1', {}, ctx, undefined, 'school-1'),
      ).rejects.toThrow(ConflictException);
    });

    it('rejects 404 on missing card', async () => {
      mockDynamo.getItem.mockResolvedValue(null);
      await expect(
        service.publishResultCard('card-x', 'enroll-x', {}, ctx, undefined, 'school-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('the exam name on a card (acadCardExamName)', () => {
    afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

    it('is absent, and no exam is read, while the switch is off', async () => {
      mockDynamo.getItem.mockResolvedValueOnce(buildCard());
      const card = await service.getResultCard('card-1', 'enroll-1', ctx, 'school-1');
      expect(card).not.toHaveProperty('examName');
      expect(mockDynamo.batchGetItems.mock.calls.flatMap((c) => c[1]).some((k: { entityKey: string }) => k.entityKey.startsWith('EXAM#'))).toBe(false);
    });

    it('is named on the single read and the list when on', async () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCardExamName: 'on' } });
      mockDynamo.batchGetItems.mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
        keys.filter((k) => k.entityKey === 'EXAM#school-1#exam-1').map(() => ({ examId: 'exam-1', examName: 'First Terminal Examination' })));
      mockDynamo.getItem.mockResolvedValueOnce(buildCard());
      await expect(service.getResultCard('card-1', 'enroll-1', ctx, 'school-1')).resolves.toMatchObject({ examName: 'First Terminal Examination' });
      mockDynamo.queryGSI.mockResolvedValueOnce({ items: [buildCard()] });
      const list = await service.listResultCards({ schoolId: 'school-1' } as never, ctx);
      expect(list.items[0]).toMatchObject({ examName: 'First Terminal Examination' });
      mockDynamo.batchGetItems.mockResolvedValue([]);
    });
  });
});
