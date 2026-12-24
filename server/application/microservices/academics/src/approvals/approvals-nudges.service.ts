/**
 * #1601 — Today nudges: a school lead reminds the class teachers of the
 * classrooms that still have marks to enter for one open exam. Each classroom
 * gets one in-app system message to its primary teacher, at most once per
 * exam, classroom and school day (the messaging dedupe key), and each queued
 * send writes an audit row. Nothing in exams, grades or results changes.
 *
 * #2420 — the same reminder for a classroom whose attendance register was not
 * taken on a school day (today or up to 30 days back), behind
 * `acadAttendanceNudge`. Admin, principal and vice principal only. At most
 * once per classroom, register day and school day.
 */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { RequestContext } from '../common/entities/base.entity';
import { MarksLeftService } from '../dashboard/marks-left.service';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { AttendanceService } from '../attendance/attendance.service';

export const NUDGE_SOURCE = 'today.nudge';
export const MAX_NUDGE_SECTIONS = 50;

export interface MarksNudgeRequest {
  schoolId: string;
  reason: 'marks_not_entered';
  examId: string;
  sectionIds: string[];
  academicYearId: string;
}

export interface AttendanceNudgeRequest {
  schoolId: string;
  reason: 'attendance_not_taken';
  /** The register day, YYYY-MM-DD: the school's today or an earlier school day. */
  date: string;
  sectionIds: string[];
}

/** Who may chase a missing register (#2420): admin, principal, vice principal. */
export const ATTENDANCE_NUDGE_ROLES: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

export type NudgeOutcome =
  | { sectionId: string; status: 'queued' | 'duplicate' | 'disabled'; marksLeft: number }
  | { sectionId: string; status: 'queued' | 'duplicate' | 'disabled'; date: string; teacherId: string }
  | { sectionId: string; status: 'skipped'; why: 'no_marks_left' | 'no_teacher' | 'not_found' | 'not_due' | 'already_taken' };

@Injectable()
export class ApprovalsNudgesService {
  private readonly logger = new Logger(ApprovalsNudgesService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identity: IdentityClientService,
    private readonly audit: AcademicAuditService,
    private readonly marks: MarksLeftService,
    private readonly messages: SystemMessagesService,
    @Optional() private readonly attendance?: AttendanceService,
  ) {}

  async nudgeAttendance(req: AttendanceNudgeRequest, context: RequestContext): Promise<{ results: NudgeOutcome[] }> {
    if (!(await academicFlagOn('acadApprovalsInbox', context.tenantId))) {
      throw new NotFoundException({ code: 'APPROVALS_INBOX_DISABLED', message: 'The approvals inbox is not turned on for this tenant', meta: { flag: 'acadApprovalsInbox' } });
    }
    if (!(await academicFlagOn('acadAttendanceNudge', context.tenantId))) {
      throw new NotFoundException({ code: 'ATTENDANCE_NUDGE_DISABLED', message: 'Attendance reminders are not turned on for this school', meta: { flag: 'acadAttendanceNudge' } });
    }
    const sectionIds = [...new Set(req.sectionIds ?? [])];
    if (req.reason !== 'attendance_not_taken' || !req.schoolId || !/^\d{4}-\d{2}-\d{2}$/.test(req.date ?? '') || sectionIds.length === 0 || sectionIds.length > MAX_NUDGE_SECTIONS) {
      throw new BadRequestException({ code: 'NUDGE_INVALID', message: `reason attendance_not_taken, schoolId, date (YYYY-MM-DD) and 1-${MAX_NUDGE_SECTIONS} sectionIds are required` });
    }
    const scope = await this.dataScope.resolveScope(context.userId, req.schoolId, context);
    if (scope.type !== 'school' || !ATTENDANCE_NUDGE_ROLES.has(scope.role ?? '')) {
      throw new ForbiddenException({ code: 'NUDGE_LEADER_ONLY', message: 'Only an admin, principal or vice principal can send an attendance reminder' });
    }
    if (!this.attendance) throw new Error('ApprovalsNudgesService: AttendanceService is not provided');

    const targets = await this.attendance.registersToRemind(req.schoolId, req.date, sectionIds, scope, context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const today = localIsoDate(await Promise.resolve(this.identity.getTenantTimezone?.(context)).catch(() => null) ?? null);

    const results: NudgeOutcome[] = [];
    for (const target of targets) {
      if (target.status === 'skipped') { results.push(target); continue; }
      const { sectionId, teacherId, classroom } = target;
      const day = target.isToday ? 'today' : `on ${req.date}`;
      const sent = await this.messages.send(context, {
        schoolId: req.schoolId,
        source: NUDGE_SOURCE,
        dedupeKey: `attendance:${req.date}:${sectionId}:${today}`,
        category: 'reminder',
        recipients: [`staff:${teacherId}`],
        title: `Attendance to take: ${classroom}`.slice(0, 120),
        body: `Attendance for ${classroom} ${day} has not been taken yet.`.slice(0, 1000),
        link: `/academics/classrooms/${encodeURIComponent(sectionId)}`,
        channels: ['in_app'],
      });
      if (sent.status === 'queued' || sent.status === 'duplicate') {
        await this.audit.commit(client, context, [], [{
          schoolId: req.schoolId,
          action: 'TODAY_NUDGE_SENT',
          target: { type: 'SystemMessage', id: sent.sendId },
          after: { reason: req.reason, date: req.date, sectionId, teacherId },
          mutationId: `today-nudge:${sent.sendId}`,
        }]);
      }
      results.push({ sectionId, status: sent.status, date: req.date, teacherId });
    }
    this.logger.log(`today nudge: schoolId=${req.schoolId} reason=attendance_not_taken date=${req.date} sections=${sectionIds.length} queued=${results.filter((r) => r.status === 'queued').length}`);
    return { results };
  }

  async nudgeMarks(req: MarksNudgeRequest, context: RequestContext): Promise<{ results: NudgeOutcome[] }> {
    if (!(await academicFlagOn('acadApprovalsInbox', context.tenantId))) {
      throw new NotFoundException({ code: 'APPROVALS_INBOX_DISABLED', message: 'The approvals inbox is not turned on for this tenant', meta: { flag: 'acadApprovalsInbox' } });
    }
    const sectionIds = [...new Set(req.sectionIds ?? [])];
    if (req.reason !== 'marks_not_entered' || !req.schoolId || !req.examId || !req.academicYearId || sectionIds.length === 0 || sectionIds.length > MAX_NUDGE_SECTIONS) {
      throw new BadRequestException({ code: 'NUDGE_INVALID', message: `reason marks_not_entered, schoolId, examId, academicYearId and 1-${MAX_NUDGE_SECTIONS} sectionIds are required` });
    }
    const scope = await this.dataScope.resolveScope(context.userId, req.schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'NUDGE_LEADER_ONLY', message: 'Only a school lead can send a nudge' });
    }

    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const left = await this.marks.marksLeft(client, context, req.schoolId, req.academicYearId, scope);
    const rows = left.sections.filter((r) => r.examId === req.examId);
    const today = localIsoDate(await Promise.resolve(this.identity.getTenantTimezone?.(context)).catch(() => null) ?? null);

    const results: NudgeOutcome[] = [];
    for (const sectionId of sectionIds) {
      const mine = rows.filter((r) => r.sectionId === sectionId);
      if (mine.length === 0) { results.push({ sectionId, status: 'skipped', why: 'not_found' }); continue; }
      const marksLeft = mine.reduce((n, r) => n + r.marksLeft, 0);
      if (marksLeft === 0) { results.push({ sectionId, status: 'skipped', why: 'no_marks_left' }); continue; }
      const row = mine[0];
      if (!row.primaryTeacherId) { results.push({ sectionId, status: 'skipped', why: 'no_teacher' }); continue; }

      const classroom = [row.sectionName, row.courseName].filter(Boolean).join(' · ') || 'your classroom';
      const sent = await this.messages.send(context, {
        schoolId: req.schoolId,
        source: NUDGE_SOURCE,
        dedupeKey: `marks:${req.examId}:${sectionId}:${today}`,
        category: 'reminder',
        recipients: [`staff:${row.primaryTeacherId}`],
        title: `Marks to enter: ${row.examName}`.slice(0, 120),
        body: `${marksLeft} mark${marksLeft === 1 ? ' is' : 's are'} still to enter for ${classroom} in ${row.examName}.`.slice(0, 1000),
        channels: ['in_app'],
      });
      if (sent.status === 'queued' || sent.status === 'duplicate') {
        await this.audit.commit(client, context, [], [{
          schoolId: req.schoolId,
          action: 'TODAY_NUDGE_SENT',
          target: { type: 'SystemMessage', id: sent.sendId },
          after: { reason: req.reason, examId: req.examId, sectionId, marksLeft },
          mutationId: `today-nudge:${sent.sendId}`,
        }]);
      }
      results.push({ sectionId, status: sent.status, marksLeft });
    }
    this.logger.log(`today nudge: schoolId=${req.schoolId} examId=${req.examId} sections=${sectionIds.length} queued=${results.filter((r) => r.status === 'queued').length}`);
    return { results };
  }
}
