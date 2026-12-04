/**
 * NET-1 (#752) — every open classroom of a school with its student count, the
 * day's attendance and the term's gradebook, from four school-wide reads
 * (classrooms, classroom enrollments, the day's classroom attendance, the
 * term's grades) grouped by classroom. The Classrooms tab made three reads per
 * classroom for the same figures.
 */
import { BadRequestException, Injectable } from '@nestjs/common';
import { decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import type { SectionsSummaryQueryDto, SectionsSummaryResponseDto, SectionSummaryItemDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { Grade } from '../common/entities/grade.entity';

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function dayState(studentCount: number, recordedCount: number): SectionSummaryItemDto['attendance']['state'] {
  if (studentCount === 0) return 'empty';
  if (recordedCount === 0) return 'not_started';
  return recordedCount >= studentCount ? 'complete' : 'in_progress';
}

function groupBy<T>(items: T[], key: (item: T) => string | undefined): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

@Injectable()
export class SectionsSummaryService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async summary(query: SectionsSummaryQueryDto, context: RequestContext): Promise<SectionsSummaryResponseDto> {
    const { schoolId, termId, academicYearId } = query;
    if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId is required', meta: {} });
    if (query.date !== undefined && !ISO_DAY.test(query.date)) {
      throw new BadRequestException({ code: 'INVALID_DATE', message: 'date must be YYYY-MM-DD', meta: { fields: ['date'] } });
    }
    const date = query.date ?? localIsoDate(await this.identityClient.getTenantTimezone(context));

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const [scope, sections, enrollments, records, grades] = await Promise.all([
      this.dataScope.resolveScope(context.userId, schoolId, context),
      this.everyPage<CourseSection>(client, 'GSI1', school, 'SECTION#',
        `entityType = :type AND isActive = :live${academicYearId ? ' AND academicYearId = :year' : ''}`,
        { ':type': 'SECTION', ':live': true, ...(academicYearId && { ':year': academicYearId }) }),
      this.everyPage<SectionEnrollment>(client, 'GSI1', school, 'SEC_ENROLL#', 'isActive = :live', { ':live': true }),
      this.everyPage<SectionAttendance>(client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SEC_ATTEND#'),
      termId
        ? this.everyPage<Grade>(client, 'GSI1', school, 'GRADE#', 'termId = :term AND attribute_exists(sectionId)', { ':term': termId })
        : Promise.resolve([] as Grade[]),
    ]);

    const rosterBySection = groupBy(enrollments, (e) => e.sectionId);
    const recordsBySection = groupBy(records.filter((r) => (r as { isActive?: boolean }).isActive !== false), (r) => r.sectionId);
    const gradesBySection = groupBy(grades, (g) => g.sectionId);

    const items = sections
      .filter((s) => this.dataScope.isSectionInScope(scope, s.sectionId))
      .map((s): SectionSummaryItemDto => {
        const roster = new Set((rosterBySection.get(s.sectionId) ?? []).map((e) => e.studentId));
        const byStatus: Record<string, number> = {};
        const recorded = new Set<string>();
        for (const r of recordsBySection.get(s.sectionId) ?? []) {
          if (!roster.has(r.studentId) || recorded.has(r.studentId) || !this.dataScope.isStudentInScope(scope, r.studentId)) continue;
          recorded.add(r.studentId);
          byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
        }
        return {
          sectionId: s.sectionId,
          studentCount: roster.size,
          attendance: { recordedCount: recorded.size, byStatus, state: dayState(roster.size, recorded.size) },
          gradebook: termId ? this.gradebook(roster, gradesBySection.get(s.sectionId) ?? []) : null,
        };
      });

    return { schoolId, date, termId: termId ?? null, items };
  }

  private gradebook(roster: Set<string>, grades: Grade[]): NonNullable<SectionSummaryItemDto['gradebook']> {
    const byStudent = new Map<string, Grade>();
    for (const g of grades) if (roster.has(g.studentId)) byStudent.set(g.studentId, g);
    const rows = [...byStudent.values()];
    const numeric = rows.map((g) => g.numericGrade).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
    return {
      gradedStudentCount: rows.length,
      finalizedCount: rows.filter((g) => g.isFinal).length,
      passingCount: rows.filter((g) => g.isPassing === true).length,
      averagePercentage: numeric.length ? Math.round((numeric.reduce((a, b) => a + b, 0) / numeric.length) * 100) / 100 : null,
    };
  }

  private everyPage<T>(client: Client, index: string, pk: string, skPrefix: string, filter?: string, values?: Record<string, unknown>): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(client, index, pk, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}
