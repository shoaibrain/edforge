/**
 * Published result cards for people without `result-cards:view`: a family reads
 * its own child's, a student their own, and a class teacher those of their class
 * for the current school year. Drafts are never returned here.
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import type { ResultCardFilterDto, ResultCardResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { Course, CourseSection } from '../common/entities/course.entity';
import type { ResultCard } from '../common/entities/result-card.entity';
import { resultCardEntityToDto } from '../common/mappers/result-card.mapper';
import { classTeachers } from '../sections/class-teachers';
import { withPositions } from './card-positions';

interface Readable {
  /** The caller's own children, or the caller as a student. */
  own: Set<string>;
  /** Students of the class the caller is class teacher of, in `classYearId`. */
  classStudents: Set<string>;
  classYearId?: string;
}

const PARALLEL = 5;

@Injectable()
export class PortalResultsService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScope: DataScopeService,
  ) {}

  async get(cardId: string, enrollmentId: string, schoolId: string, scope: DataScope, context: RequestContext): Promise<ResultCardResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const card = await this.dynamoDBClient.getItem<ResultCard>(client, context.tenantId, EntityKeyBuilder.resultCard(enrollmentId, cardId));
    const readable = card && card.schoolId === schoolId ? await this.readable(client, scope, schoolId, context) : undefined;
    const [positioned] = readable ? await this.positionedForClass(client, [card!], readable, context) : [];
    const dto = positioned ? this.visible(positioned, readable!) : undefined;
    if (!dto) {
      throw new NotFoundException({
        errorCode: 'RESULT_CARD_NOT_FOUND',
        message: `ResultCard ${cardId} for enrollment ${enrollmentId} not found`,
      });
    }
    return dto;
  }

  /** Every matching card in one answer: the caller's set is one family or one class. */
  async list(filter: ResultCardFilterDto & { schoolId: string }, scope: DataScope, context: RequestContext): Promise<{ items: ResultCardResponseDto[]; hasMore: false }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const readable = await this.readable(client, scope, filter.schoolId, context);
    const students = [...new Set([...readable.own, ...readable.classStudents])]
      .filter((id) => !filter.studentId || id === filter.studentId);

    let cards: ResultCard[] = [];
    if (students.length && filter.examId) {
      cards = await this.cardsAt(client, 'GSI3', `exam#${filter.examId}`, context);
    } else {
      for (let i = 0; i < students.length; i += PARALLEL) {
        const found = await Promise.all(students.slice(i, i + PARALLEL).map((id) => this.cardsOfStudent(client, id, filter, context)));
        cards.push(...found.flat());
      }
    }

    const wanted = new Set(students);
    const matching = cards
      .filter((c) =>
        c.schoolId === filter.schoolId
        && wanted.has(c.studentId)
        && (!filter.enrollmentId || c.enrollmentId === filter.enrollmentId)
        && (!filter.termId || c.termId === filter.termId)
        && (!filter.academicYearId || c.academicYearId === filter.academicYearId)
        && (!filter.status || c.status === filter.status)
        && (filter.isTerminalExam === undefined || c.isTerminalExam === filter.isTerminalExam));
    const items = (await this.positionedForClass(client, matching, readable, context))
      .map((c) => this.visible(c, readable))
      .filter((dto): dto is ResultCardResponseDto => !!dto)
      .sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
    return { items, hasMore: false };
  }

  /** Positions are worked out only for cards whose reader is shown them: a family never is. */
  private async positionedForClass(client: DynamoDBDocumentClient, cards: ResultCard[], readable: Readable, context: RequestContext): Promise<ResultCard[]> {
    const shown = cards.filter((c) => c.status === 'published' && readable.classStudents.has(c.studentId));
    if (!shown.length) return cards;
    const positioned = new Map((await withPositions(this.dynamoDBClient, client, context.tenantId, shown)).map((c) => [c.cardId, c]));
    return cards.map((c) => positioned.get(c.cardId) ?? c);
  }

  /** The card as this caller may see it, or nothing. A family never sees a rank or another student's figures. */
  private visible(card: ResultCard, readable: Readable): ResultCardResponseDto | undefined {
    if (card.isActive === false || card.status !== 'published') return undefined;
    if (readable.classStudents.has(card.studentId) && card.academicYearId === readable.classYearId) return resultCardEntityToDto(card);
    if (!readable.own.has(card.studentId)) return undefined;
    const dto = resultCardEntityToDto(card);
    return {
      ...dto,
      classRank: null,
      sectionRank: null,
      publishedBy: null,
      createdBy: undefined,
      updatedBy: undefined,
      courseScores: dto.courseScores.map((s) => ({ ...s, classAverage: null, highestInClass: null })),
    };
  }

  private async readable(client: DynamoDBDocumentClient, scope: DataScope, schoolId: string, context: RequestContext): Promise<Readable> {
    if (scope.type === 'student') return { own: new Set(scope.studentIds), classStudents: new Set() };
    // A teacher may also be a parent here.
    const linked = await this.dataScope.resolveLinkedScope(context.userId, schoolId, context);
    return { own: new Set(linked.studentIds), ...(await this.classOf(client, scope, schoolId, context)) };
  }

  /** The class teacher rule of the classroom list (`classTeachers`), for the current school year. */
  private async classOf(client: DynamoDBDocumentClient, scope: DataScope, schoolId: string, context: RequestContext): Promise<Pick<Readable, 'classStudents' | 'classYearId'>> {
    const none = { classStudents: new Set<string>() };
    if (!scope.staffId || !scope.sections?.length) return none;
    const classYearId = (await this.identityClient.getCurrentAcademicYear(schoolId, context))?.yearId;
    if (!classYearId) return none;
    const rows = await queryEveryPage<CourseSection>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
        'attribute_exists(courseId) AND isActive = :live AND academicYearId = :year',
        { ':live': true, ':year': classYearId },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const sections = rows.filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && s.status !== 'closed');
    const courseIds = [...new Set(sections.filter((s) => !s.gradeLevel).map((s) => s.courseId!))];
    const courses = courseIds.length
      ? await this.dynamoDBClient.batchGetItems<Course>(client, courseIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.course(schoolId, id) })))
      : [];
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context));
    const mine = classTeachers(sections, new Map(courses.map((c) => [c.courseId, c.gradeLevels ?? []])), today)
      .find((item) => item.staffId === scope.staffId);
    const rooms = new Set(mine?.sections.map((s) => s.sectionId));
    return {
      classYearId,
      classStudents: new Set(scope.sections.filter((s) => rooms.has(s.sectionId)).flatMap((s) => s.studentIds)),
    };
  }

  private async cardsOfStudent(client: DynamoDBDocumentClient, studentId: string, filter: { schoolId: string; enrollmentId?: string }, context: RequestContext): Promise<ResultCard[]> {
    const enrollments = await queryEveryPage<{ enrollmentId: string }>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<{ enrollmentId: string }>(
        client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with',
        'tenantId = :tenantId AND schoolId = :schoolId',
        { ':tenantId': context.tenantId, ':schoolId': filter.schoolId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const ids = [...new Set(enrollments.map((e) => e.enrollmentId))].filter((id) => !filter.enrollmentId || id === filter.enrollmentId);
    const cards = await Promise.all(ids.map((id) => this.cardsAt(client, 'GSI2', `enrollment#${id}`, context)));
    return cards.flat();
  }

  private cardsAt(client: DynamoDBDocumentClient, index: 'GSI2' | 'GSI3', partition: string, context: RequestContext): Promise<ResultCard[]> {
    return queryEveryPage<ResultCard>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<ResultCard>(
        client, index, partition, 'result-card#', 'begins_with',
        'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}
