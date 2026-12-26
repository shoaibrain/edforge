/**
 * #1782 — an exam invigilation duty roster: every dated sitting of a
 * scheduled exam staffs each chosen room with the same number of
 * invigilators, spreading duties evenly and moving people between rooms.
 * Printed as a PDF by the school administration; nothing is stored, one
 * audit row records the print. Staff come through identity's own list on
 * the caller's token, so no new access is granted.
 */
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { InvigilationDuty } from '@aibrains/pdf-renderer';
import type { InvigilationRosterQueryDto } from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Exam } from '../common/entities/exam.entity';
import { ExamProgressService } from '../exams/exam-progress.service';
import type { ExamTimetableDto } from '../exams/exam-timetable';
import { IssuedDocumentsService } from './issued-documents.service';
import { PRINTERS } from './id-cards.service';
import { StaffIdCardsService } from './staff-id-cards.service';

export interface Sitting {
  date: string;
  startTime?: string;
  endTime?: string;
}

export interface Invigilator {
  staffId: string;
  name: string;
}

export interface RosterPdf {
  buffer: Buffer;
  fileName: string;
}

/**
 * The exam's dated sittings in the window, in time order. Papers on one day
 * whose times overlap form one sitting spanning all of them, so nobody is
 * rostered into two rooms at once. Papers with no time sit with the day's
 * first timed sitting, or form one sitting on a day with no times.
 */
export function sittingsOf(timetable: ExamTimetableDto, from?: string, to?: string): Sitting[] {
  const out: Sitting[] = [];
  for (const day of timetable.days) {
    if ((from && day.date < from) || (to && day.date > to)) continue;
    const timed = day.papers
      .filter((p) => p.startTime)
      .map((p) => ({ startTime: p.startTime!, endTime: p.endTime && p.endTime > p.startTime! ? p.endTime : p.startTime! }))
      .sort((a, b) => a.startTime.localeCompare(b.startTime) || a.endTime.localeCompare(b.endTime));
    if (!timed.length && day.papers.length) out.push({ date: day.date });
    let open: { startTime: string; endTime: string; hasEnd: boolean } | undefined;
    const close = () => {
      if (open) out.push({ date: day.date, startTime: open.startTime, ...(open.hasEnd && { endTime: open.endTime }) });
    };
    for (const t of timed) {
      const hasEnd = t.endTime !== t.startTime;
      if (open && (t.startTime < open.endTime || t.startTime === open.startTime)) {
        if (t.endTime > open.endTime) open.endTime = t.endTime;
        open.hasEnd ||= hasEnd;
      } else {
        close();
        open = { ...t, hasEnd };
      }
    }
    close();
  }
  return out;
}

/**
 * Fills every room of every sitting with `perRoom` people, nobody twice in a
 * sitting and nobody `away` that day: the person with the fewest duties so
 * far goes first, preferring someone who was not in that room last time,
 * then staff order.
 */
export function assignInvigilators(
  sittings: Sitting[],
  rooms: string[],
  staff: Invigilator[],
  perRoom: number,
  away: (staffId: string, date: string) => boolean = () => false,
): { duties: InvigilationDuty[]; load: Map<string, number> } {
  const need = rooms.length * perRoom;
  const load = new Map(staff.map((s) => [s.staffId, 0]));
  const lastRoom = new Map<string, string>();
  const rank = new Map(staff.map((s, i) => [s.staffId, i]));
  const duties: InvigilationDuty[] = [];
  for (const sitting of sittings) {
    const free = new Set(staff.filter((s) => !away(s.staffId, sitting.date)).map((s) => s.staffId));
    if (free.size < need) {
      throw new ConflictException({
        code: 'NOT_ENOUGH_INVIGILATORS',
        message: `The sitting on ${sitting.date} needs ${need} invigilators but ${free.size} of the ${staff.length} chosen staff are available`,
        meta: { needed: need, staff: staff.length, available: free.size, date: sitting.date },
      });
    }
    for (const room of rooms) {
      const picked = staff
        .filter((s) => free.has(s.staffId))
        .sort((a, b) =>
          load.get(a.staffId)! - load.get(b.staffId)!
          || Number(lastRoom.get(a.staffId) === room) - Number(lastRoom.get(b.staffId) === room)
          || rank.get(a.staffId)! - rank.get(b.staffId)!)
        .slice(0, perRoom);
      for (const p of picked) {
        free.delete(p.staffId);
        load.set(p.staffId, load.get(p.staffId)! + 1);
        lastRoom.set(p.staffId, room);
      }
      duties.push({ ...sitting, room, invigilators: picked.map((p) => p.name) });
    }
  }
  return { duties, load };
}

@Injectable()
export class InvigilationRosterService {
  private readonly logger = new Logger(InvigilationRosterService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identity: IdentityClientService,
    private readonly documents: IssuedDocumentsService,
    private readonly exams: ExamProgressService,
    private readonly staffList: StaffIdCardsService,
  ) {}

  async render(examId: string, query: InvigilationRosterQueryDto, context: RequestContext): Promise<RosterPdf> {
    const { schoolId } = query;
    if (!(await academicFlagOn('acadInvigilationRoster', context.tenantId))) {
      throw new ConflictException({ code: 'INVIGILATION_ROSTER_DISABLED', message: 'Invigilation rosters are not turned on for this tenant', meta: { flag: 'acadInvigilationRoster' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !PRINTERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'INVIGILATION_ROSTER_FORBIDDEN', message: 'Only the school administration prints invigilation rosters' });
    }
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'SCHOOL_SCOPE_REQUIRED', message: 'An invigilation roster covers the whole school; it needs whole-school access' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.dynamoDb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ code: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found at the school` });
    }
    if (exam.status === 'draft') {
      throw new ConflictException({ code: 'EXAM_NOT_SCHEDULED', message: 'Schedule the exam before printing a roster; a draft timetable can still change' });
    }
    const sittings = sittingsOf(await this.exams.timetable(examId, schoolId, context), query.from, query.to);
    if (!sittings.length) {
      throw new ConflictException({ code: 'NO_SITTINGS', message: 'The exam has no dated papers in this window' });
    }

    const roomIds = [...new Set(query.rooms)];
    const rooms = await Promise.all(roomIds.map(async (id) => {
      const loc = await this.identity.getLocation(schoolId, id, context);
      if (!loc || loc.isActive === false || loc.schoolId !== schoolId) {
        throw new NotFoundException({ code: 'ROOM_NOT_FOUND', message: `Room ${id} not found at the school`, meta: { roomId: id } });
      }
      return [loc.buildingName?.trim(), loc.roomNumber].filter(Boolean).join(' · ');
    }));

    const chosen = query.staff && [...new Set(query.staff)];
    const active = await this.staffList.activeStaff(schoolId, chosen ? undefined : 'teacher', context);
    const staff = chosen ? active.filter((s) => chosen.includes(s.staffId)) : active;
    if (chosen && staff.length !== chosen.length) {
      const here = new Set(staff.map((s) => s.staffId));
      throw new NotFoundException({ code: 'STAFF_NOT_AT_SCHOOL', message: 'Some staff are not active at this school', meta: { staffIds: chosen.filter((id) => !here.has(id)) } });
    }
    const people: Invigilator[] = staff
      .map((s) => ({ staffId: s.staffId, name: [s.firstName, s.lastSurname].map((p) => p?.trim()).filter(Boolean).join(' ') || s.staffUniqueId || s.staffId }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const leave = await this.approvedLeave(schoolId, sittings, people, context);
    const { duties, load } = assignInvigilators(sittings, rooms, people, query.perRoom,
      (staffId, date) => (leave.get(staffId) ?? []).some((l) => l.startDate <= date && date <= l.endDate));

    await this.audit.commit(client, context, [], [{
      schoolId, action: 'EXAM_INVIGILATION_ROSTER_PRINTED', target: { type: 'exam', id: examId },
      after: { roomIds, staffIds: people.map((p) => p.staffId), perRoom: query.perRoom, sittings: sittings.length, staffOnLeave: leave.size, ...(query.from && { from: query.from }), ...(query.to && { to: query.to }) },
    }]);

    const look = await this.documents.look(schoolId, context, 'INVIGILATION_ROSTER');
    const buffer = await pdfRenderer().renderInvigilationRosterPdf({
      data: { examName: exam.examName, duties, load: people.map((p) => ({ name: p.name, duties: load.get(p.staffId) ?? 0 })) },
      template: look.template,
      branding: look.branding,
      settings: look.settings,
    });
    this.logger.log(JSON.stringify({ event: 'pdf_generated', docType: 'INVIGILATION_ROSTER', schoolId, examId, sittings: sittings.length, rooms: rooms.length, staff: people.length, sizeBytes: buffer.length }));
    const slug = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
    return { buffer, fileName: `${slug(exam.examName) || 'exam'}_invigilation.pdf` };
  }

  /**
   * Approved leave of the chosen staff across the sittings, by staff id, read
   * through identity's own school leave list (the leaders' read). A cut-off
   * list is refused rather than risk rostering someone on leave.
   */
  private async approvedLeave(schoolId: string, sittings: Sitting[], people: Invigilator[], context: RequestContext): Promise<Map<string, Array<{ startDate: string; endDate: string }>>> {
    const dates = sittings.map((s) => s.date).sort();
    const { rows, truncated } = await this.identity.listApprovedLeave(schoolId, { from: dates[0], to: dates[dates.length - 1] }, context);
    if (truncated) {
      throw new ConflictException({ code: 'LEAVE_LIST_TOO_LONG', message: 'Too much staff leave in this window to check; print a shorter window with from and to' });
    }
    const chosen = new Set(people.map((p) => p.staffId));
    const out = new Map<string, Array<{ startDate: string; endDate: string }>>();
    for (const r of rows) {
      if (!chosen.has(r.staffId)) continue;
      out.set(r.staffId, [...(out.get(r.staffId) ?? []), { startDate: r.startDate, endDate: r.endDate }]);
    }
    return out;
  }
}
