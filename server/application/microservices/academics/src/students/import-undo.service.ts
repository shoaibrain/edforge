import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { HttpClientService } from '@app/http-client';
import {
  IMPORT_UNDO_PAGE_ROWS,
  type ImportUndoDto, type ImportUndoReasonCode, type ImportUndoResultDto, type ImportUndoRowDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { examScoreStudentGsi2pk } from '../common/entities/exam-score.entity';
import { resultCardEnrollmentGsi2pk } from '../common/entities/result-card.entity';
import { internalAssessmentEnrollmentGsi2pk } from '../common/entities/internal-assessment.entity';
import type { IemisImportJob } from '../common/entities/iemis-import-job.entity';
import { IemisImportJobsService } from './iemis-import-jobs.service';
import { StudentsService } from './students.service';

type Reason = ImportUndoRowDto['reasons'][number];
const reason = (code: ImportUndoReasonCode, message: string): Reason => ({ code, message });

/** What a check found: nothing, a record that keeps the student, or no answer. */
type Found = 'none' | 'some' | 'unknown';

/**
 * #1939 / C8.1 — undo a background student import. Only students the job
 * created are candidates: the job's `new` rows, each confirmed as created by
 * the job's user at the job's school while the job ran. A candidate is
 * removed only when nothing hangs off it (attendance, marks, assessments,
 * result cards, exam records, or any money in finance); a check that cannot
 * answer keeps the student. Removal is the existing one-student removal
 * (open enrollments withdrawn, status inactive), so counts, events and audit
 * follow the usual path.
 */
@Injectable()
export class ImportUndoService {
  private readonly logger = new Logger(ImportUndoService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly jobs: IemisImportJobsService,
    private readonly students: StudentsService,
    private readonly http: HttpClientService,
  ) {}

  async undo(jobId: string, dto: ImportUndoDto, context: RequestContext): Promise<ImportUndoResultDto> {
    const job = await this.jobs.getGeneric(jobId, dto.schoolId, { tenantId: context.tenantId, jwtToken: context.jwtToken });
    if (job.status !== 'succeeded' && job.status !== 'failed') {
      throw new BadRequestException({ code: 'IMPORT_UNDO_JOB_RUNNING', message: 'The import is still running; undo it once it has finished' });
    }
    const created = (job.rowOutcomes ?? []).filter((r) => r.outcome === 'new' && r.studentId).sort((a, b) => a.row - b.row);
    const fromRow = dto.fromRow ?? 1;
    const remaining = created.filter((r) => r.row >= fromRow);
    const page = remaining.slice(0, IMPORT_UNDO_PAGE_ROWS);
    const next = remaining[IMPORT_UNDO_PAGE_ROWS];

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows: ImportUndoRowDto[] = [];
    let removed = 0;
    for (const r of page) {
      const studentId = r.studentId!;
      const reasons = await this.blockers(client, job, studentId, context);
      if (reasons === 'removed') {
        rows.push({ row: r.row, studentId, outcome: 'skip', reasons: [reason('already_removed', 'The student was already removed')] });
        continue;
      }
      if (reasons.length) {
        rows.push({ row: r.row, studentId, outcome: 'keep', reasons });
        continue;
      }
      if (!dto.dryRun) {
        try {
          await this.students.deleteStudent(studentId, context);
          removed++;
        } catch (err) {
          rows.push({ row: r.row, studentId, outcome: 'keep', reasons: [reason('remove_failed', (err as Error)?.message || 'The student could not be removed')] });
          continue;
        }
      }
      rows.push({ row: r.row, studentId, outcome: 'remove', reasons: [] });
    }
    this.logger.log({ action: 'import_undo', jobId, dryRun: !!dto.dryRun, checked: rows.length, removed });

    const counts = { remove: 0, keep: 0, skip: 0 };
    for (const r of rows) counts[r.outcome]++;
    return {
      jobId,
      dryRun: !!dto.dryRun,
      removed,
      rows,
      counts,
      ...(next && { nextFromRow: next.row }),
      outcomesTruncated: !!job.rowOutcomesTruncated,
    };
  }

  /** Why the student must stay, or 'removed' when the student is already gone. */
  private async blockers(client: DynamoDBDocumentClient, job: IemisImportJob, studentId: string, context: RequestContext): Promise<Reason[] | 'removed'> {
    const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) return [reason('not_created_by_job', 'The student could not be found')];
    if (!createdByJob(student, job)) return [reason('not_created_by_job', 'The student was not created by this import')];
    if (student.status === 'inactive') return 'removed';

    const reasons: Reason[] = [];
    const add = (found: Found, code: ImportUndoReasonCode, message: string) => {
      if (found === 'some') reasons.push(reason(code, message));
      if (found === 'unknown' && !reasons.some((x) => x.code === 'check_incomplete')) reasons.push(reason('check_incomplete', 'A record check could not finish; try again'));
    };
    const t = { ':tenantId': context.tenantId };

    add(await this.any(client, GSIKeyBuilder.attendanceStudent(context.tenantId, studentId)), 'has_attendance', 'Attendance has been taken for the student');
    add(await this.any(client, studentId, 'GRADE#', 'tenantId = :tenantId', t), 'has_marks', 'The student has grades');
    add(await this.any(client, examScoreStudentGsi2pk(studentId), undefined, 'tenantId = :tenantId', t), 'has_marks', 'The student has exam marks');

    const enrollments = await this.dynamoDBClient.queryGSIFilled<Enrollment>(
      client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with', 'tenantId = :tenantId', t, undefined, 50,
    );
    if (enrollments.partial || enrollments.hasMore) add('unknown', 'check_incomplete', '');
    for (const e of enrollments.items) {
      add(await this.any(client, resultCardEnrollmentGsi2pk(e.enrollmentId), undefined, 'tenantId = :tenantId', t), 'has_marks', 'The student has a result card');
      const byEnrollment = await this.dynamoDBClient.queryGSIFilled<{ entityType?: string }>(
        client, 'GSI2', internalAssessmentEnrollmentGsi2pk(context.tenantId, e.enrollmentId), undefined, 'eq', undefined, undefined, undefined, 50,
      );
      if (byEnrollment.partial) add('unknown', 'check_incomplete', '');
      if (byEnrollment.items.some((x) => x.entityType === 'INTERNAL_ASSESSMENT')) add('some', 'has_marks', 'The student has internal assessment marks');
      if (byEnrollment.items.some((x) => x.entityType !== 'INTERNAL_ASSESSMENT')) add('some', 'has_exam_records', 'The student has board or external exam records');
    }

    const money = await this.money(job.schoolId, studentId, context);
    if (money === 'some') reasons.push(reason('has_money', 'The student has an invoice, a payment, a balance or previous dues'));
    if (money === 'unknown') reasons.push(reason('money_unchecked', 'Finance could not be asked about the student; try again'));
    return [...new Map(reasons.map((x) => [`${x.code}|${x.message}`, x])).values()];
  }

  private async any(client: DynamoDBDocumentClient, pk: string, sk?: string, filter?: string, values?: Record<string, unknown>): Promise<Found> {
    const page = await this.dynamoDBClient.queryGSIFilled(client, 'GSI2', pk, sk, sk ? 'begins_with' : 'eq', filter, values, undefined, 1);
    if (page.items.length > 0) return 'some';
    return page.partial ? 'unknown' : 'none';
  }

  /**
   * Any money for the student at the school: an invoice of any status, or an
   * account with a balance, a payment or previous dues. Asked of finance with
   * the operator's own token; any failure is 'unknown', never 'none'.
   */
  private async money(schoolId: string, studentId: string, context: RequestContext): Promise<Found> {
    const base = `${process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010'}/finance/schools/${encodeURIComponent(schoolId)}`;
    const ctx = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const q = `studentId=${encodeURIComponent(studentId)}`;
    try {
      const [invoices, accounts] = await Promise.all([
        this.http.get<{ items?: unknown[]; hasMore?: boolean; partial?: boolean }>(`${base}/invoices?${q}&limit=1`, {}, ctx),
        this.http.get<{ items?: Array<{ balance?: number; totalPaid?: number; openingBalance?: number | null }> }>(`${base}/student-accounts?${q}`, {}, ctx),
      ]);
      if (!Array.isArray(invoices.data?.items) || !Array.isArray(accounts.data?.items)) return 'unknown';
      if (invoices.data.items.length > 0) return 'some';
      // The filtered read can stop before reaching the student's invoice: an empty page with more to read is not "none".
      if (invoices.data.hasMore || invoices.data.partial) return 'unknown';
      const touched = accounts.data.items.some((a) => (a.balance ?? 0) !== 0 || (a.totalPaid ?? 0) !== 0 || a.openingBalance != null);
      return touched ? 'some' : 'none';
    } catch (err) {
      this.logger.warn({ action: 'import_undo.money_unchecked', studentId, message: (err as Error)?.message });
      return 'unknown';
    }
  }
}

/** Created at the job's school by the job's user between the job being queued and finishing. */
export function createdByJob(student: Pick<Student, 'primarySchoolId' | 'createdBy' | 'createdAt'>, job: Pick<IemisImportJob, 'schoolId' | 'createdBy' | 'createdAt' | 'completedAt' | 'updatedAt'>): boolean {
  const end = job.completedAt ?? job.updatedAt;
  return student.primarySchoolId === job.schoolId
    && student.createdBy === job.createdBy
    && student.createdAt >= job.createdAt
    && (!end || student.createdAt <= end);
}
