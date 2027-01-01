import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { asReleased } from '../results/publish-run';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { DocType, GradeSheetFormat, GradeSheetSubject, GradeSheetTerm } from '@aibrains/pdf-renderer';
import { schoolGradeToCanonical } from '@aibrains/shared-types';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { ResultCard, ResultCardCourseScore } from '../common/entities/result-card.entity';
import type { Course } from '../common/entities/course.entity';
import type { Exam } from '../common/entities/exam.entity';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';

/** The template each grade-sheet layout prints on. */
export const GRADE_SHEET_DOC_TYPE: Record<GradeSheetFormat, DocType> = {
  see: 'SEE_GRADE_SHEET',
  neb: 'NEB_GRADE_SHEET',
  school: 'REPORT_CARD',
};

/** SEE layout for grade 10, NEB for 11 and 12, the school's own otherwise; read from the school's label at print time. */
export function gradeSheetFormat(gradeLevel: string | undefined): GradeSheetFormat {
  const canonical = schoolGradeToCanonical(gradeLevel ?? '');
  if (canonical === '10') return 'see';
  if (canonical === '11' || canonical === '12') return 'neb';
  return 'school';
}

/** A subject's theory and practical parts, when the card has them. */
function partsOf(score: ResultCardCourseScore): GradeSheetSubject['parts'] {
  if (!score.components || score.components.length < 2) return undefined;
  return score.components.map((c) => ({ label: c.label ?? c.code, obtained: c.obtained, fullMarks: c.fullMarks }));
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Credit-weighted over every graded subject when each one has credit hours,
 * as NEB states a cumulative GPA; otherwise the mean of the yearly GPAs.
 */
export function cumulativeGpaOf(terms: GradeSheetTerm[]): number | undefined {
  const graded = terms.flatMap((t) => t.subjects.filter((s) => !s.notGraded && typeof s.gradePoint === 'number'));
  if (graded.length > 0 && graded.every((s) => typeof s.creditHours === 'number' && s.creditHours > 0)) {
    const credits = graded.reduce((n, s) => n + s.creditHours!, 0);
    return round2(graded.reduce((n, s) => n + s.gradePoint! * s.creditHours!, 0) / credits);
  }
  const gpas = terms.map((t) => t.gpa).filter((g): g is number => typeof g === 'number');
  return gpas.length > 0 ? round2(gpas.reduce((a, b) => a + b, 0) / gpas.length) : undefined;
}

const hasNg = (term: GradeSheetTerm) => term.subjects.some((s) => s.grade === 'NG');

/** Nepal: an NG subject has no grade point, and a result with one states no GPA. */
function withoutNgPoints(term: GradeSheetTerm): GradeSheetTerm {
  if (!hasNg(term)) return term;
  // Keys are removed, not set to undefined: the paper's content is stored as it is.
  const printed = { ...term, subjects: term.subjects.map((s) => ({ ...s })) };
  delete printed.gpa;
  for (const subject of printed.subjects) if (subject.grade === 'NG') delete subject.gradePoint;
  return printed;
}

/**
 * #1858 B7 — what a grade-sheet or a transcript prints, read from the
 * student's published result cards at this school. Read only: it never
 * changes a card, an exam or a score, so the exam flow is untouched.
 */
@Injectable()
export class ResultPapersService {
  private metadataReader?: TenantMetadataReaderService;

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
  ) {}

  async gradeSheet(client: DynamoDBDocumentClient, schoolId: string, studentId: string, resultCardId: string, context: RequestContext): Promise<{ format: GradeSheetFormat; term: GradeSheetTerm }> {
    const { cards } = await this.publishedCards(client, schoolId, studentId, context);
    const card = cards.find((c) => c.cardId === resultCardId);
    if (!card) {
      throw new NotFoundException({ code: 'RESULT_CARD_NOT_PUBLISHED', message: 'No published result card with this id for this student at the school', meta: { resultCardId } });
    }
    const years = await this.identity.getAcademicYears(schoolId, context).catch(() => []);
    const term = await this.termOf(client, schoolId, card, years, context);
    const printed = (await this.nepalNg([term], context)) ? withoutNgPoints(term) : term;
    return { format: gradeSheetFormat(printed.gradeLevel), term: printed };
  }

  /** The student's newest published card for one exam, or undefined. */
  async cardIdForExam(client: DynamoDBDocumentClient, schoolId: string, studentId: string, examId: string, context: RequestContext): Promise<string | undefined> {
    const { cards } = await this.publishedCards(client, schoolId, studentId, context);
    return cards.filter((c) => c.examId === examId).sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''))[0]?.cardId;
  }

  async transcript(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<{ years: GradeSheetTerm[]; cumulativeGpa?: number }> {
    const { cards } = await this.publishedCards(client, schoolId, studentId, context);
    const byYear = new Map<string, ResultCard>();
    for (const c of cards.filter((x) => x.isTerminalExam)) {
      const held = byYear.get(c.academicYearId);
      if (!held || (c.publishedAt ?? '') > (held.publishedAt ?? '')) byYear.set(c.academicYearId, c);
    }
    if (byYear.size === 0) {
      throw new ConflictException({ code: 'NO_PUBLISHED_RESULTS', message: 'The student has no published final result at this school yet' });
    }
    const years = await this.identity.getAcademicYears(schoolId, context).catch(() => []);
    const start = (yearId: string) => years.find((y) => y.yearId === yearId)?.startDate ?? '';
    const ordered = [...byYear.values()].sort((a, b) => start(a.academicYearId).localeCompare(start(b.academicYearId)) || (a.publishedAt ?? '').localeCompare(b.publishedAt ?? ''));
    const read: GradeSheetTerm[] = [];
    for (const c of ordered) read.push(await this.termOf(client, schoolId, c, years, context));
    const withheld = await this.nepalNg(read, context);
    const terms = withheld ? read.map(withoutNgPoints) : read;
    const cumulativeGpa = withheld ? undefined : cumulativeGpaOf(terms);
    return { years: terms, ...(cumulativeGpa !== undefined && { cumulativeGpa }) };
  }

  /**
   * Whether these results are a Nepal school's with an NG subject. An issued
   * paper is stored and reprinted as it is, so a failed read refuses it rather
   * than guess the kind of school.
   */
  private async nepalNg(terms: GradeSheetTerm[], context: RequestContext): Promise<boolean> {
    if (!terms.some(hasNg)) return false;
    this.metadataReader ??= new TenantMetadataReaderService();
    const archetype = await this.metadataReader.getArchetype(context.tenantId).catch(() => {
      throw new ServiceUnavailableException({ code: 'SCHOOL_PROFILE_UNAVAILABLE', message: 'The paper could not be prepared. Try again.' });
    });
    return archetype === 'PABSON';
  }

  private async termOf(
    client: DynamoDBDocumentClient, schoolId: string, card: ResultCard,
    years: Array<{ yearId: string; name: string }>, context: RequestContext,
  ): Promise<GradeSheetTerm> {
    const [exam, courses] = await Promise.all([
      this.dynamoDb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, card.examId)).catch(() => null),
      Promise.all(card.courseScores.map((s) => this.dynamoDb.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, s.courseId)).catch(() => null))),
    ]);
    const letterGpa = card.division === undefined;
    return {
      academicYear: years.find((y) => y.yearId === card.academicYearId)?.name,
      gradeLevel: card.studentIdentity?.gradeLevel,
      examName: exam?.examName,
      subjects: card.courseScores.map((s, i) => ({
        name: s.courseName ?? courses[i]?.courseName ?? s.academicSubject ?? '',
        ...(typeof courses[i]?.credits === 'number' && courses[i]!.credits > 0 && { creditHours: courses[i]!.credits }),
        grade: s.grade,
        ...(!s.notGraded && { gradePoint: s.gpa }),
        ...(s.notGraded && { notGraded: true }),
        ...(partsOf(s) && { parts: partsOf(s) }),
      })),
      ...(letterGpa && { gpa: card.termGpa, finalGrade: card.overallGrade }),
    };
  }

  /** Published, live cards of the student's enrollments at this school, newest year first. */
  private async publishedCards(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<{ cards: ResultCard[] }> {
    const enrollments = (await queryEveryPage<Enrollment>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.queryGSI<Enrollment>(client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, pageSize, false, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })).filter((e) => e.schoolId === schoolId && e.tenantId === context.tenantId);
    const cards: ResultCard[] = [];
    for (const e of enrollments) {
      const rows = await queryEveryPage<ResultCard>(async (startKey, pageSize) => {
        const r = await this.dynamoDb.queryGSI<ResultCard>(client, 'GSI2', `enrollment#${e.enrollmentId}`, 'result-card#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, pageSize, true, startKey);
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      });
      const released = await asReleased(this.dynamoDb, client, context.tenantId, rows);
      cards.push(...released.filter((c) => c.isActive && c.status === 'published' && c.schoolId === schoolId && c.studentId === studentId && c.tenantId === context.tenantId));
    }
    return { cards };
  }
}
