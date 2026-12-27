/**
 * #2387 — the printable exam routine: every sitting of a scheduled exam with
 * the subject each grade sits, on the school's letterhead. Printed by the
 * school administration; nothing is stored, one audit row records the print.
 */
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ExamRoutineRow } from '@aibrains/pdf-renderer';
import type { ExamRoutineQueryDto } from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Exam } from '../common/entities/exam.entity';
import { ExamProgressService } from '../exams/exam-progress.service';
import type { ExamTimetableDto, TimetablePaper } from '../exams/exam-timetable';
import { IssuedDocumentsService } from './issued-documents.service';
import { PRINTERS } from './id-cards.service';

export interface ExamRoutinePdfFile {
  buffer: Buffer;
  fileName: string;
}

/** One row per date and time in timetable order, undated papers last; a cell lists what the grade sits then. */
export function routineRows(timetable: ExamTimetableDto, grades: string[]): ExamRoutineRow[] {
  const rows = new Map<string, ExamRoutineRow>();
  const add = (paper: TimetablePaper, date?: string) => {
    const subject = paper.courseName?.trim() || paper.courseCode?.trim();
    if (!subject || !paper.gradeLevels.some((g) => grades.includes(g))) return;
    const key = `${date ?? ''}|${paper.startTime ?? ''}|${paper.endTime ?? ''}`;
    const row = rows.get(key) ?? {
      ...(date && { date }),
      ...(paper.startTime && { startTime: paper.startTime }),
      ...(paper.endTime && { endTime: paper.endTime }),
      subjects: grades.map(() => ''),
    };
    grades.forEach((grade, i) => {
      if (!paper.gradeLevels.includes(grade) || row.subjects[i].split(' / ').includes(subject)) return;
      row.subjects[i] = row.subjects[i] ? `${row.subjects[i]} / ${subject}` : subject;
    });
    rows.set(key, row);
  };
  for (const day of timetable.days) for (const paper of day.papers) add(paper, day.date);
  for (const paper of timetable.unscheduled) add(paper);
  return [...rows.values()];
}

@Injectable()
export class ExamRoutineService {
  private readonly logger = new Logger(ExamRoutineService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly documents: IssuedDocumentsService,
    private readonly exams: ExamProgressService,
  ) {}

  async render(examId: string, query: ExamRoutineQueryDto, context: RequestContext): Promise<ExamRoutinePdfFile> {
    const { schoolId } = query;
    if (!(await academicFlagOn('acadExamRoutinePdf', context.tenantId))) {
      throw new ConflictException({ code: 'EXAM_ROUTINE_DISABLED', message: 'Exam routine printing is not turned on for this tenant', meta: { flag: 'acadExamRoutinePdf' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !PRINTERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'EXAM_ROUTINE_FORBIDDEN', message: 'Only the school administration prints exam routines' });
    }
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'SCHOOL_SCOPE_REQUIRED', message: 'An exam routine covers the whole school; it needs whole-school access' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.dynamoDb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ code: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found at the school` });
    }
    if (exam.status === 'draft') {
      throw new ConflictException({ code: 'EXAM_NOT_SCHEDULED', message: 'Schedule the exam before printing its routine; a draft timetable can still change' });
    }
    const grades = exam.gradeLevels ?? [];
    if (!grades.length) {
      throw new ConflictException({ code: 'EXAM_GRADES_UNKNOWN', message: 'Set the exam\'s grades before printing its routine' });
    }
    const rows = routineRows(await this.exams.timetable(examId, schoolId, context), grades);
    if (!rows.some((r) => r.date)) {
      throw new ConflictException({ code: 'NO_SITTINGS', message: 'The exam has no dated papers yet' });
    }

    await this.audit.commit(client, context, [], [{ schoolId, action: 'EXAM_ROUTINE_PRINTED', target: { type: 'exam', id: examId }, after: { sittings: rows.length } }]);

    const look = await this.documents.look(schoolId, context, 'EXAM_ROUTINE');
    const buffer = await pdfRenderer().renderExamRoutinePdf({
      data: { examName: exam.examName, grades, rows },
      template: look.template,
      branding: look.branding,
      settings: look.settings,
    });
    this.logger.log(JSON.stringify({ event: 'pdf_generated', docType: 'EXAM_ROUTINE', schoolId, examId, sittings: rows.length, grades: grades.length, sizeBytes: buffer.length }));
    const slug = exam.examName.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
    return { buffer, fileName: `${slug || 'exam'}_routine.pdf` };
  }
}
