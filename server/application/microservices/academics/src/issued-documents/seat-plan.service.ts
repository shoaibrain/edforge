/**
 * #1782 — an exam seat plan: the students sitting a scheduled exam (on one
 * day, or every grade of the exam) spread across the rooms the school picks,
 * with neighbouring seats going to different grades. Printed as a PDF by the
 * school administration; nothing is stored, one audit row records the print.
 */
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { SeatPlanRoom } from '@aibrains/pdf-renderer';
import type { SeatPlanQueryDto } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { Student } from '../common/entities/student.entity';
import type { Exam } from '../common/entities/exam.entity';
import { ExamProgressService } from '../exams/exam-progress.service';
import { IssuedDocumentsService } from './issued-documents.service';
import { PRINTERS, studentName } from './id-cards.service';

export interface SeatCandidate {
  studentId: string;
  name: string;
  studentNumber?: string;
  gradeLevel: string;
}

export interface SeatPlanPdf {
  buffer: Buffer;
  fileName: string;
}

const byNumberThenName = (a: SeatCandidate, b: SeatCandidate) =>
  (a.studentNumber ?? '').localeCompare(b.studentNumber ?? '', undefined, { numeric: true }) || a.name.localeCompare(b.name);

/**
 * Takes one student from each grade in turn, so seats next to each other go
 * to different grades while more than one grade is left, then fills the
 * rooms in the order given. Throws NOT_ENOUGH_SEATS when they do not fit.
 */
export function allocateSeats(
  candidates: SeatCandidate[],
  rooms: Array<{ room: string; seats: number }>,
  className: (grade: string) => string = (g) => g,
): SeatPlanRoom[] {
  const total = rooms.reduce((n, r) => n + r.seats, 0);
  if (candidates.length > total) {
    throw new ConflictException({
      code: 'NOT_ENOUGH_SEATS', message: `${candidates.length} students sit the exam but the rooms seat ${total}`,
      meta: { students: candidates.length, seats: total },
    });
  }
  const grades = [...new Set(candidates.map((c) => c.gradeLevel))]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((g) => candidates.filter((c) => c.gradeLevel === g).sort(byNumberThenName));
  const order: SeatCandidate[] = [];
  for (let i = 0; order.length < candidates.length; i++) {
    for (const g of grades) if (g[i]) order.push(g[i]);
  }
  const out: SeatPlanRoom[] = [];
  let next = 0;
  for (const r of rooms) {
    const seated = order.slice(next, next + r.seats);
    next += seated.length;
    if (!seated.length) break;
    out.push({
      room: r.room,
      seats: seated.map((c, i) => ({ seat: i + 1, name: c.name, ...(c.studentNumber && { studentNumber: c.studentNumber }), className: className(c.gradeLevel) })),
    });
  }
  return out;
}

@Injectable()
export class SeatPlanService {
  private readonly logger = new Logger(SeatPlanService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identity: IdentityClientService,
    private readonly documents: IssuedDocumentsService,
    private readonly exams: ExamProgressService,
  ) {}

  async render(examId: string, query: SeatPlanQueryDto, context: RequestContext): Promise<SeatPlanPdf> {
    const { schoolId, date } = query;
    if (!(await academicFlagOn('acadSeatPlans', context.tenantId))) {
      throw new ConflictException({ code: 'SEAT_PLANS_DISABLED', message: 'Seat plans are not turned on for this tenant', meta: { flag: 'acadSeatPlans' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !PRINTERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'SEAT_PLANS_FORBIDDEN', message: 'Only the school administration prints seat plans' });
    }
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'SCHOOL_SCOPE_REQUIRED', message: 'A seat plan covers the whole school; it needs whole-school access' });
    }
    const roomIds = [...new Set(query.rooms)];
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.dynamoDb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ code: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found at the school` });
    }
    if (exam.status === 'draft') {
      throw new ConflictException({ code: 'EXAM_NOT_SCHEDULED', message: 'Schedule the exam before printing a seat plan; a draft timetable can still change' });
    }

    if (!exam.gradeLevels?.length) {
      throw new ConflictException({ code: 'EXAM_GRADES_UNKNOWN', message: 'Set the exam\'s grades before printing a seat plan' });
    }
    let grades = exam.gradeLevels;
    if (date) {
      const timetable = await this.exams.timetable(examId, schoolId, context);
      grades = [...new Set((timetable.days.find((d) => d.date === date)?.papers ?? []).flatMap((p) => p.gradeLevels))];
      if (!grades.length) {
        throw new ConflictException({ code: 'NO_PAPERS_ON_DATE', message: `The exam has no paper on ${date}`, meta: { date } });
      }
    }

    const rooms = await Promise.all(roomIds.map(async (id) => {
      const loc = await this.identity.getLocation(schoolId, id, context);
      if (!loc || loc.isActive === false || loc.schoolId !== schoolId) {
        throw new NotFoundException({ code: 'ROOM_NOT_FOUND', message: `Room ${id} not found at the school`, meta: { roomId: id } });
      }
      const seats = query.seatsPerRoom ?? loc.capacity;
      if (!seats || seats < 1) {
        throw new ConflictException({ code: 'ROOM_CAPACITY_UNKNOWN', message: `Room ${loc.roomNumber} has no capacity; set it or give seatsPerRoom`, meta: { roomId: id } });
      }
      return { id, room: [loc.buildingName?.trim(), loc.roomNumber].filter(Boolean).join(' · '), seats };
    }));

    const candidates = await this.candidates(client, schoolId, exam.academicYearId, new Set(grades), context);
    const plan = allocateSeats(candidates, rooms);

    await this.audit.commit(client, context, [], [{
      schoolId, action: 'EXAM_SEAT_PLAN_PRINTED', target: { type: 'exam', id: examId },
      after: { ...(date && { date }), roomIds, students: candidates.length },
    }]);

    const look = await this.documents.look(schoolId, context, 'SEAT_PLAN');
    const buffer = await pdfRenderer().renderSeatPlanPdf({
      data: { examName: exam.examName, ...(date && { date }), rooms: plan },
      template: look.template,
      branding: look.branding,
      settings: look.settings,
    });
    this.logger.log(JSON.stringify({ event: 'pdf_generated', docType: 'SEAT_PLAN', schoolId, examId, rooms: plan.length, students: candidates.length, sizeBytes: buffer.length }));
    const slug = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
    return { buffer, fileName: `${slug(exam.examName) || 'exam'}${date ? `_${date}` : ''}_seat-plan.pdf` };
  }

  /** Students enrolled at the school this year in one of the grades, one entry each. */
  private async candidates(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    academicYearId: string,
    grades: Set<string>,
    context: RequestContext,
  ): Promise<SeatCandidate[]> {
    const enrollments = await queryEveryPage<Enrollment>(async (startKey, limit) => {
      const page = await this.dynamoDb.queryGSI<Enrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${academicYearId}#`, 'begins_with',
        undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const enrolled = new Map<string, Enrollment>();
    for (const e of enrollments) {
      if (e.entityType !== 'ENROLLMENT' || e.schoolId !== schoolId) continue;
      if (e.status !== 'enrolled' && e.status !== 'active') continue;
      if (!grades.has(e.gradeLevel)) continue;
      enrolled.set(e.studentId, e);
    }
    const students = new Map((await this.dynamoDb.batchGetItems<Student>(client, [...enrolled.keys()].map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) }))))
      .map((s) => [s.studentId, s]));
    const out: SeatCandidate[] = [];
    for (const [studentId, e] of enrolled) {
      const s = students.get(studentId);
      if (s?.mergedIntoStudentId) continue;
      out.push({
        studentId,
        name: (s && studentName(s)) || e.studentName?.trim() || s?.studentNumber || studentId,
        ...(s?.studentNumber && { studentNumber: s.studentNumber }),
        gradeLevel: e.gradeLevel,
      });
    }
    return out;
  }
}
