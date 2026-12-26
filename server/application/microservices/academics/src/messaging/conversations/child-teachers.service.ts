import { Injectable } from '@nestjs/common';
import { decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../../common/entities/base.entity';
import type { CourseSection } from '../../common/entities/course.entity';
import type { SectionEnrollment } from '../../common/entities/section-enrollment.entity';
import { staffOnDate } from '../../sections/section-staff';

/**
 * #1798 — who teaches a child today: the staff on the classrooms the child is
 * enrolled in (the teacher of record, assistants and other classroom staff,
 * with their dated assignments). This is the one rule that decides who a
 * family or student may write to, and who a teacher may write to a family
 * about, so it reads live enrolment and classroom records every time.
 */
@Injectable()
export class ChildTeachersService {
  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
  ) {}

  async teachingStaffIds(studentId: string, schoolId: string, context: RequestContext): Promise<Set<string>> {
    const today = localIsoDate(await this.identity.getTenantTimezone(context));
    const staff = new Set<string>();
    for (const section of await this.sectionsOn(studentId, schoolId, today, context)) {
      for (const s of staffOnDate(section, today)) staff.add(s.staffId);
    }
    return staff;
  }

  /** The live classrooms at the school the child is enrolled in on `today`. */
  async sectionsOn(studentId: string, schoolId: string, today: string, context: RequestContext): Promise<CourseSection[]> {
    const client = this.ddb.getSystemClient();
    // GSI2's key is the bare student id, shared across tenants, so the tenant is filtered too.
    const enrolments = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
      const r = await this.ddb.queryGSI<SectionEnrollment>(
        client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
        'isActive = :live AND tenantId = :tenantId', { ':live': true, ':tenantId': context.tenantId },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 100);
    const sectionIds = new Set<string>();
    for (const e of enrolments) {
      const began = (e.beginDate ?? e.enrolledAt)?.slice(0, 10);
      if (e.schoolId === schoolId && (!began || began <= today)) sectionIds.add(e.sectionId);
    }
    const sections: CourseSection[] = [];
    for (const sectionId of sectionIds) {
      const section = await this.ddb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
      if (!section || section.isActive === false || section.schoolId !== schoolId) continue;
      sections.push(section);
    }
    return sections;
  }
}
