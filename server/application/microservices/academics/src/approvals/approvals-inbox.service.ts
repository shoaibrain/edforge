/**
 * #1601 — "Needs you": what waits for the caller's decision at one school.
 * Read-only: each item names the existing route that decides it, and that
 * route keeps its own checks. A source answers only for a caller it would
 * answer on its own route. A source the caller's role does not decide is
 * listed in `notForCaller`, a source switched off for the tenant in
 * `switchedOff`, and a source whose read fails in `unavailable` (count
 * unknown). A kind in none of the three was read, so its count is true.
 *
 * Sources: pending staff leave (identity, over API-B with the caller's token);
 * closed exams whose results wait to be published (needs `exams:transition`);
 * pending student leave for a leader, or a teacher for their own students
 * (`acadStudentLeave`, the leave queue's own scope); published guardian forms
 * past their due date, for the roles that may close them (`acadGuardianForms`);
 * refunds and draft agreements finance says the caller can approve (finance's
 * own read over API-B, switch `finApprovalsRead`).
 */
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage, asked } from '@app/common-utils';
import { addDaysUTC } from '../common/school-calendar';
import type { ApprovalInboxItemDto, ApprovalInboxKind, ApprovalInboxResponseDto } from '@aibrains/shared-types';
import { APPROVAL_INBOX_KINDS } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { Exam } from '../common/entities/exam.entity';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { DataScopeService } from '../common/services/data-scope.service';
import { StudentLeaveService } from '../student-leave/student-leave.service';
import { GuardianFormsService } from '../guardian-forms/guardian-forms.service';
import { IdentityLeaveReader } from './identity-leave-reader';
import { FinanceApprovalsReader, type FinanceApprovalAction, type WithheldSource } from './finance-approvals-reader';

/** Pending leave that ended this long ago is stale; identity caps a range at 400 days. */
const LEAVE_LOOKBACK_DAYS = 60;
const LEAVE_LOOKAHEAD_DAYS = 330;
/** The roles the student-leave route lets decide (student-leave.service DECIDER_ROLES). */
const STUDENT_LEAVE_DECIDERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher']);
/** The roles the guardian-forms route lets close a form (guardian-forms.service MANAGER_ROLES). */
const FORM_MANAGERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff']);
/** A form left open longer than this after its due date is not surfaced again. */
const FORM_LOOKBACK_DAYS = 30;

type SourceRead = ApprovalInboxItemDto[] | WithheldSource;
type SourceState = 'read' | WithheldSource | 'unavailable';
type SourceResult = { kind: ApprovalInboxKind; state: SourceState; items: ApprovalInboxItemDto[] };

function kindsIn(results: SourceResult[], state: SourceState): ApprovalInboxKind[] {
  return results.filter((r) => r.state === state).map((r) => r.kind);
}

@Injectable()
export class ApprovalsInboxService {
  private readonly logger = new Logger(ApprovalsInboxService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
    private readonly leave: IdentityLeaveReader,
    private readonly dataScope: DataScopeService,
    private readonly studentLeaves: StudentLeaveService,
    private readonly forms: GuardianFormsService,
    private readonly finance: FinanceApprovalsReader,
  ) {}

  async inbox(schoolId: string, context: RequestContext): Promise<ApprovalInboxResponseDto> {
    if (!(await academicFlagOn('acadApprovalsInbox', context.tenantId))) {
      throw new NotFoundException({ code: 'APPROVALS_INBOX_DISABLED', message: 'The approvals inbox is not turned on for this tenant', meta: { flag: 'acadApprovalsInbox' } });
    }
    const results = await Promise.all([
      this.run('staff_leave', () => this.staffLeave(schoolId, context)),
      this.run('results_publish', () => this.resultsToPublish(schoolId, context)),
      this.run('student_leave', () => this.studentLeave(schoolId, context)),
      this.run('guardian_form', () => this.formsToClose(schoolId, context)),
      this.run('finance', () => this.financeWaiting(schoolId, context)),
    ]);
    const items = results.flatMap((r) => r.items).sort((a, b) => (a.since ?? '').localeCompare(b.since ?? '') || a.id.localeCompare(b.id));
    const counts = Object.fromEntries(APPROVAL_INBOX_KINDS.map((k) => [k, 0])) as Record<ApprovalInboxKind, number>;
    for (const i of items) counts[i.kind] += 1;
    return {
      schoolId,
      total: items.length,
      counts,
      items,
      unavailable: kindsIn(results, 'unavailable'),
      notForCaller: kindsIn(results, 'not_for_caller'),
      switchedOff: kindsIn(results, 'switched_off'),
    };
  }

  private async run(kind: ApprovalInboxKind, read: () => Promise<SourceRead>): Promise<SourceResult> {
    try {
      const out = await read();
      return Array.isArray(out) ? { kind, state: 'read', items: out } : { kind, state: out, items: [] };
    } catch (error) {
      this.logger.warn(`approvals inbox: ${kind} unavailable: ${(error as Error).message}`);
      return { kind, state: 'unavailable', items: [] };
    }
  }

  private async staffLeave(schoolId: string, context: RequestContext): Promise<SourceRead> {
    const today = localIsoDate(await Promise.resolve(this.identity.getTenantTimezone?.(context)).catch(() => null) ?? null);
    const rows = await this.leave.pending(schoolId, addDaysUTC(today, -LEAVE_LOOKBACK_DAYS), addDaysUTC(today, LEAVE_LOOKAHEAD_DAYS), context);
    if (!Array.isArray(rows)) return rows;
    return rows
      .filter((l) => l.status === 'pending' && l.schoolId === schoolId)
      .map((l) => {
        const base = `/staff/${encodeURIComponent(l.staffId)}/leave/${encodeURIComponent(l.leaveId)}`;
        return {
          kind: 'staff_leave' as const,
          id: l.leaveId,
          title: `${l.staffName}: ${l.leaveType} leave`,
          since: l.createdAt,
          approve: { method: 'PATCH' as const, path: `${base}/approve` },
          reject: { method: 'PATCH' as const, path: `${base}/reject` },
          staffLeave: { staffId: l.staffId, staffName: l.staffName, leaveType: l.leaveType, startDate: l.startDate, endDate: l.endDate, totalDays: l.totalDays },
        };
      });
  }

  private async resultsToPublish(schoolId: string, context: RequestContext): Promise<SourceRead> {
    if (context.role !== 'TenantAdmin') {
      const decision = asked(await this.identity.checkPermission(context.userId, 'exams', 'transition', schoolId, {
        tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role,
      }));
      if (!decision?.allowed) return 'not_for_caller';
    }
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exams = await this.every<Exam>(client, `tenant#${context.tenantId}#school#${schoolId}`, 'exam#');
    return exams
      .filter((e) => e.isActive !== false && e.status === 'closed' && e.schoolId === schoolId)
      .map((e) => ({
        kind: 'results_publish' as const,
        id: e.examId,
        title: `Publish results: ${e.examName}`,
        since: e.updatedAt,
        approve: { method: 'PATCH' as const, path: `/academics/exams/${encodeURIComponent(e.examId)}/status?schoolId=${encodeURIComponent(schoolId)}`, body: { targetStatus: 'published' } },
        results: { examName: e.examName, academicYearId: e.academicYearId, endDate: e.endDate },
      }));
  }

  private async studentLeave(schoolId: string, context: RequestContext): Promise<SourceRead> {
    if (!(await academicFlagOn('acadStudentLeave', context.tenantId))) return 'switched_off';
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (!role || !STUDENT_LEAVE_DECIDERS.has(role)) return 'not_for_caller';
    const { items } = await this.studentLeaves.queue({ schoolId, status: 'pending' }, context);
    const pending = items.filter((l) => l.status === 'pending' && l.schoolId === schoolId);
    if (pending.length === 0) return [];
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const ids = [...new Set(pending.map((l) => l.studentId))];
    const students = await this.ddb.batchGetItems<Student>(client, ids.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    const names = new Map(students.map((s) => [s.studentId, [s.preferredName || s.firstName, s.lastName].filter(Boolean).join(' ')]));
    const byId = new Map(students.map((s) => [s.studentId, s]));
    const askerIds = [...new Set(pending.map((l) => l.requestedBy).filter(Boolean))];
    const askers = new Map(await Promise.all(askerIds.map(async (id) => [id, await this.identity.displayNameOf(id, context)] as const)));
    return pending.map((l) => {
      const path = `/academics/students/${encodeURIComponent(l.studentId)}/leave-requests/${encodeURIComponent(l.leaveId)}?schoolId=${encodeURIComponent(schoolId)}`;
      const studentName = names.get(l.studentId) || undefined;
      const gradeLevel = byId.get(l.studentId)?.currentGradeLevel;
      const requestedByName = askers.get(l.requestedBy);
      return {
        kind: 'student_leave' as const,
        id: l.leaveId,
        title: `${studentName ?? 'Student'}: ${l.category} leave`,
        since: l.requestedAt,
        approve: { method: 'PATCH' as const, path, body: { action: 'approve', version: l.version } },
        reject: { method: 'PATCH' as const, path, body: { action: 'reject', version: l.version } },
        studentLeave: {
          studentId: l.studentId,
          ...(studentName && { studentName }),
          ...(gradeLevel && { gradeLevel }),
          ...(requestedByName && { requestedByName }),
          category: l.category,
          fromDate: l.fromDate,
          toDate: l.toDate,
          days: l.days,
          requestedVia: l.requestedVia,
        },
      };
    });
  }

  private async formsToClose(schoolId: string, context: RequestContext): Promise<SourceRead> {
    if (!(await academicFlagOn('acadGuardianForms', context.tenantId))) return 'switched_off';
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (!role || !FORM_MANAGERS.has(role)) return 'not_for_caller';
    const today = localIsoDate(await Promise.resolve(this.identity.getTenantTimezone?.(context)).catch(() => null) ?? null);
    const { items } = await this.forms.list({ schoolId, from: addDaysUTC(today, -FORM_LOOKBACK_DAYS) }, context);
    return items
      .filter((f) => f.status === 'published' && f.schoolId === schoolId && f.dueDate < today)
      .map((f) => {
        const base = `/academics/forms/${encodeURIComponent(f.formId)}`;
        const school = `schoolId=${encodeURIComponent(schoolId)}`;
        return {
          kind: 'guardian_form' as const,
          id: f.formId,
          title: `Review and close: ${f.title}`,
          since: f.dueDate,
          approve: { method: 'PATCH' as const, path: `${base}?${school}`, body: { action: 'close', version: f.version } },
          guardianForm: { title: f.title, dueDate: f.dueDate, responsesPath: `${base}/responses?${school}` },
        };
      });
  }

  private async financeWaiting(schoolId: string, context: RequestContext): Promise<SourceRead> {
    const rows = await this.finance.waiting(schoolId, context);
    if (!Array.isArray(rows)) return rows;
    const prefix = `/finance/schools/${encodeURIComponent(schoolId)}/`;
    const action = (a: FinanceApprovalAction | undefined) =>
      a && (a.method === 'POST' || a.method === 'PATCH') && typeof a.path === 'string' && a.path.startsWith(prefix) ? { method: a.method, path: a.path } : undefined;
    return rows.flatMap((f) => {
      const approve = f.canApprove === true ? action(f.approve) : undefined;
      if (!approve || typeof f.id !== 'string' || typeof f.kind !== 'string') return [];
      const reject = f.canDecline === true ? action(f.decline) : undefined;
      return [{
        kind: 'finance' as const,
        id: f.id,
        title: f.kind === 'refund' ? `Approve refund${f.summary ? `: ${f.summary}` : ''}` : f.kind === 'agreement' ? 'Activate fee agreement' : `Approve ${f.kind}`,
        ...(f.requestedAt && { since: f.requestedAt }),
        approve,
        ...(reject && { reject }),
        finance: {
          type: f.kind,
          ...(f.summary && { summary: f.summary }),
          ...(Array.isArray(f.studentIds) && { studentIds: f.studentIds }),
          ...(typeof f.amount === 'number' && { amount: f.amount }),
          ...(f.currency && { currency: f.currency }),
          ...(f.requestedAt && { requestedAt: f.requestedAt }),
        },
      }];
    });
  }

  private every<T>(client: DynamoDBDocumentClient, pk: string, skPrefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.ddb.queryGSI<T>(client, 'GSI1', pk, skPrefix, 'begins_with', undefined, undefined, undefined, limit, true, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}
