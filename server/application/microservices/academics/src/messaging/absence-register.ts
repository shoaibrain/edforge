import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import type { AttendancePolicy } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import { sectionsDueOn } from '../common/section-operational';
import { membershipsOn } from '../section-attendance/attendance-scan';

export interface AbsenceRegisterReads {
  schoolWeek(schoolId: string, context: RequestContext): Promise<number[]>;
  /** The school's attendance mode; undefined when it cannot be read, so every meeting classroom owes a mark. */
  mode(schoolId: string, context: RequestContext): Promise<AttendancePolicy | undefined>;
}

/**
 * #2373: an absence note waits until the student's register for the day is
 * final, so a late arrival is never reported as absent. Final means every
 * classroom the student is on the roster of that day and that owes attendance
 * that day (the attendance-due rule the backlog uses) has recorded the student.
 * A student no classroom owes a mark that day stands on the school-day record.
 */
export class AbsenceRegister {
  private readonly logger = new Logger(AbsenceRegister.name);

  constructor(private readonly ddb: Pick<DynamoDBClientService, 'queryGSI' | 'batchGetItems'>, private readonly reads: AbsenceRegisterReads) {}

  async finalFor(client: DynamoDBDocumentClient, schoolId: string, date: string, studentIds: readonly string[], context: RequestContext): Promise<Set<string>> {
    return (await this.dayFor(client, schoolId, date, studentIds, context)).final;
  }

  /** `finalFor` plus, with `allMarks`, every mark the students' classrooms of that day recorded for them. */
  async dayFor(
    client: DynamoDBDocumentClient, schoolId: string, date: string, studentIds: readonly string[], context: RequestContext, allMarks = false,
  ): Promise<{ final: Set<string>; marks: SectionAttendance[] }> {
    if (!studentIds.length) return { final: new Set(), marks: [] };
    const { tenantId } = context;
    try {
      const [schoolWeek, mode, registerFlagOn] = await Promise.all([
        this.reads.schoolWeek(schoolId, context),
        this.reads.mode(schoolId, context).catch(() => undefined),
        academicFlagOn('acadRegisterSections', context.tenantId),
      ]);
      // gsi2pk is the bare student id, shared across tenants: membershipsOn drops other tenants' rows.
      const memberships = await Promise.all(studentIds.map((studentId) => queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
        const page = await this.ddb.queryGSI<SectionEnrollment>(
          client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
          'tenantId = :tenantId AND schoolId = :schoolId', { ':tenantId': tenantId, ':schoolId': schoolId },
          undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      })));
      const classrooms = studentIds.map((_, i) => [...new Set(membershipsOn(memberships[i], tenantId, schoolId, date).map((m) => m.sectionId))]);
      const sectionIds = [...new Set(classrooms.flat())];
      const sections = new Map((await this.ddb.batchGetItems<CourseSection>(client, sectionIds.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.section(schoolId, id) }))))
        .map((s) => [s.sectionId, s]));
      const owed = classrooms.map((ids) => sectionsDueOn(ids.map((id) => sections.get(id)).filter((s): s is CourseSection => !!s), date, { schoolWeek, registerFlagOn, mode })
        .map((s) => s.sectionId));
      const markKeys = studentIds.flatMap((studentId, i) => (allMarks ? classrooms[i] : owed[i]).map((sectionId) => ({ tenantId, entityKey: EntityKeyBuilder.sectionAttendance(date, sectionId, studentId) })));
      const marks = await this.ddb.batchGetItems<SectionAttendance>(client, markKeys);
      const marked = new Set(marks.map((m) => `${m.sectionId}#${m.studentId}`));
      return { final: new Set(studentIds.filter((studentId, i) => owed[i].every((sectionId) => marked.has(`${sectionId}#${studentId}`)))), marks };
    } catch (err) {
      this.logger.warn({ action: 'absence.register.unavailable', schoolId, date, error: err instanceof Error ? err.message : 'unknown' });
      throw new ServiceUnavailableException({ code: 'ABSENCE_REGISTER_UNAVAILABLE', message: 'Whether the day\'s register is final could not be read. Nothing was sent; retry.', meta: { schoolId, date } });
    }
  }
}
