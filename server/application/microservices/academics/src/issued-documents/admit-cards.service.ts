/**
 * #1782 — admit cards for a classroom sitting one of the school's own exams,
 * printed by the school administration (TenantAdmin, Principal,
 * VicePrincipal) as a PDF, two to an A4 page. Each card lists the papers the
 * classroom's grade sits, from the exam's timetable. Nothing is stored; one
 * audit row records who printed which students' cards, before any photo read.
 */
import { schoolHead } from './doc-verify-index.service';
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { AdmitCardData, AdmitCardPaper } from '@aibrains/pdf-renderer';
import type { AdmitCardsQueryDto, AdmitCardPrintStatusDto } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { Course, CourseSection } from '../common/entities/course.entity';
import type { Exam } from '../common/entities/exam.entity';
import { ExamProgressService } from '../exams/exam-progress.service';
import type { ExamTimetableDto } from '../exams/exam-timetable';
import { IssuedDocumentsService, schoolToday } from './issued-documents.service';
import { CardCheckService } from './card-check.service';
import { IdCardsService, PRINTERS, assertReplaceChosen, studentName } from './id-cards.service';

export interface AdmitCardsPdf {
  buffer: Buffer;
  fileName: string;
}

/** The papers a grade sits, dated ones in timetable order and then the undated ones. */
export function papersForGrade(timetable: ExamTimetableDto, grade: string): AdmitCardPaper[] {
  const subject = (p: { courseName?: string; courseCode?: string }) => p.courseName?.trim() || p.courseCode?.trim() || '';
  const sits = (p: { gradeLevels: string[] }) => p.gradeLevels.includes(grade);
  return [
    ...timetable.days.flatMap((d) => d.papers.filter(sits).map((p) => ({ subject: subject(p), date: d.date, ...(p.startTime && { startTime: p.startTime }), ...(p.endTime && { endTime: p.endTime }) }))),
    ...timetable.unscheduled.filter(sits).map((p) => ({ subject: subject(p), ...(p.startTime && { startTime: p.startTime }), ...(p.endTime && { endTime: p.endTime }) })),
  ].filter((p) => p.subject);
}

/** The card stands until the last paper's day; with any paper still undated it has no end yet. */
export function lastSittingDay(papers: readonly AdmitCardPaper[]): string | undefined {
  if (!papers.length || papers.some((p) => !p.date)) return undefined;
  return papers.map((p) => p.date as string).sort().at(-1);
}

interface AdmitPrint {
  sectionId: string;
  studentIds: string[];
  printedAt: string;
}

const printKey = (schoolId: string, examId: string, sectionId: string): string => `ADMIT_PRINT#${schoolId}#${examId}#${sectionId}`;

@Injectable()
export class AdmitCardsService {
  private readonly logger = new Logger(AdmitCardsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly idCards: IdCardsService,
    private readonly documents: IssuedDocumentsService,
    private readonly exams: ExamProgressService,
    private readonly checks: CardCheckService,
  ) {}

  async render(examId: string, query: AdmitCardsQueryDto, context: RequestContext, replace = false): Promise<AdmitCardsPdf> {
    const { schoolId, sectionId } = query;
    const scope = await this.assertPrinter(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const [exam, section] = await Promise.all([
      this.dynamoDb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId)),
      this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId)),
    ]);
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ code: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found at the school` });
    }
    if (exam.status === 'draft') {
      throw new ConflictException({ code: 'EXAM_NOT_SCHEDULED', message: 'Schedule the exam before printing admit cards; a draft timetable can still change' });
    }
    if (!section || section.isActive === false) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    }
    if (!this.dataScope.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }
    if (!exam.gradeLevels?.length) {
      throw new ConflictException({ code: 'EXAM_GRADES_UNKNOWN', message: 'Set the exam\'s grades before printing admit cards' });
    }
    const grade = await this.gradeOf(client, section, context);
    if (!grade) {
      throw new ConflictException({ code: 'SECTION_GRADE_UNKNOWN', message: 'Set the classroom\'s grade before printing admit cards' });
    }
    if (!exam.gradeLevels.includes(grade)) {
      throw new ConflictException({ code: 'SECTION_NOT_IN_EXAM', message: 'This classroom\'s grade does not sit this exam', meta: { gradeLevel: grade } });
    }
    const papers = papersForGrade(await this.exams.timetable(examId, schoolId, context), grade);
    if (!papers.length) {
      throw new ConflictException({ code: 'NO_PAPERS_FOR_GRADE', message: 'The exam has no papers for this classroom\'s grade yet', meta: { gradeLevel: grade } });
    }

    assertReplaceChosen(replace, query.students);
    const members = await this.idCards.members(client, schoolId, sectionId, query.students, context);
    const students = new Map((await this.dynamoDb.batchGetItems<Student>(client, members.map((m) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(m.studentId) }))))
      .map((s) => [s.studentId, s]));

    await this.audit.commit(client, context, [], [{
      schoolId, action: 'STUDENT_ADMIT_CARDS_PRINTED', target: { type: 'section', id: sectionId },
      after: { examId, studentIds: members.map((m) => m.studentId) },
    }]);

    const [photos, look] = await Promise.all([
      this.idCards.photos(client, members.map((m) => m.studentId), schoolId, context),
      this.documents.look(schoolId, context, 'ADMIT_CARD'),
    ]);
    const className = section.sectionName?.trim() || [section.courseName, section.sectionNumber].filter(Boolean).join(' ');
    const validUntil = lastSittingDay(papers);
    const checks = await this.checks.issue(client, members.map((m) => ({ holderId: m.studentId, firstName: students.get(m.studentId)?.firstName, lastName: students.get(m.studentId)?.lastName })), {
      kind: 'admit_card', schoolId, schoolName: look.branding.schoolName ?? '', head: schoolHead(look.branding), issuedOn: schoolToday(look.timezone), scope: examId, ...(validUntil && { validUntil }), replace,
    }, context);
    const cards: AdmitCardData[] = members.map((m) => {
      const s = students.get(m.studentId);
      const check = checks.get(m.studentId);
      return {
        name: (s && studentName(s)) || m.studentName?.trim() || m.studentNumber || m.studentId,
        studentNumber: s?.studentNumber ?? m.studentNumber,
        className,
        rollNumber: m.rollNumber,
        photoSrc: photos.get(m.studentId),
        ...(check && { verifyUrl: check.verifyUrl, cardNumber: check.cardNumber }),
      };
    });
    const buffer = await pdfRenderer().renderAdmitCardPdf({
      data: { examName: exam.examName, papers, cards },
      template: look.template,
      branding: look.branding,
      settings: look.settings,
    });
    await this.markPrinted(client, schoolId, examId, sectionId, members.map((m) => m.studentId), context);
    this.logger.log(JSON.stringify({ event: 'pdf_generated', docType: 'ADMIT_CARDS', schoolId, examId, sectionId, cards: cards.length, papers: papers.length, photos: photos.size, checkCodes: checks.size, sizeBytes: buffer.length }));
    const slug = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
    return { buffer, fileName: `${slug(className) || 'classroom'}_${slug(exam.examName) || 'exam'}_admit-cards.pdf` };
  }

  /** #2689 — which classrooms have their cards, for the school administration. */
  async printStatus(examId: string, schoolId: string, context: RequestContext): Promise<AdmitCardPrintStatusDto> {
    await this.assertPrinter(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.dynamoDb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ code: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found at the school` });
    }
    const rows: AdmitPrint[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDb.query<AdmitPrint>(client, context.tenantId, printKey(schoolId, examId, ''), undefined, undefined, undefined, undefined, startKey);
      rows.push(...page.items);
      startKey = decodeKey(page.lastEvaluatedKey);
    } while (startKey);
    return {
      printed: rows.map((r) => ({ sectionId: r.sectionId, students: r.studentIds.length, printedAt: r.printedAt })),
      students: new Set(rows.flatMap((r) => r.studentIds)).size,
    };
  }

  private async assertPrinter(schoolId: string, context: RequestContext) {
    if (!(await academicFlagOn('acadAdmitCards', context.tenantId))) {
      throw new ConflictException({ code: 'ADMIT_CARDS_DISABLED', message: 'Admit cards are not turned on for this tenant', meta: { flag: 'acadAdmitCards' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !PRINTERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'ADMIT_CARDS_FORBIDDEN', message: 'Only the school administration prints admit cards' });
    }
    return scope;
  }

  /** Keeps who has a card. Never stops the PDF: the audit row is the record of the print. */
  private async markPrinted(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, schoolId: string, examId: string, sectionId: string, studentIds: string[], context: RequestContext,
  ): Promise<void> {
    const entityKey = printKey(schoolId, examId, sectionId);
    try {
      const before = await this.dynamoDb.getItem<AdmitPrint>(client, context.tenantId, entityKey);
      await this.dynamoDb.putItem(client, {
        tenantId: context.tenantId, entityKey, entityType: 'ADMIT_CARD_PRINT', schoolId, examId, sectionId,
        studentIds: [...new Set([...(before?.studentIds ?? []), ...studentIds])], printedAt: new Date().toISOString(), printedBy: context.userId,
      });
    } catch (error) {
      this.logger.warn(`admit cards: could not record the print for exam ${examId} (${(error as Error).message})`);
    }
  }

  /** The classroom's grade, or its course's only grade. */
  private async gradeOf(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, section: CourseSection, context: RequestContext): Promise<string | undefined> {
    if (section.gradeLevel) return section.gradeLevel;
    if (!section.courseId) return undefined;
    const course = await this.dynamoDb.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(section.schoolId, section.courseId));
    return course?.gradeLevels?.length === 1 ? course.gradeLevels[0] : undefined;
  }
}
