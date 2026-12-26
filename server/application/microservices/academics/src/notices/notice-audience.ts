import { decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { NoticeAudienceEntity, NoticeEntity } from './notices.service';
import { guardianMayReceive, skippedRecipients, studentIsCurrent, type SkippedRecipients } from '../messaging/family-recipients';
import { readingGuardians } from '../common/record-access';

/** One family member a notice reaches: a guardian or a portal student, with the students that bring them in. */
export interface NoticeFamilyMember {
  party: string;
  kind: 'guardian' | 'student';
  /** The person's login, which their read receipt is keyed by. */
  userId: string;
  name: string;
  students: Array<{ studentId: string; name: string }>;
}

const fullName = (first?: string, last?: string) => [first, last].filter(Boolean).join(' ').trim();

/**
 * The families a notice reaches, by the rule the notice board uses to show it:
 * no filter is every student; a grade, classroom, tag or group filter is any of
 * them, and only the people the family-message rule allows
 * (`messaging/family-recipients.ts`). The publish announcement and the readers
 * report both read it here, so "who was told" and "who has not read" are the
 * same people.
 */
export class NoticeAudienceResolver {
  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'query' | 'queryGSI'>,
    private readonly identity: Pick<IdentityClientService, 'getTenantTimezone'>,
  ) {}

  /** `onSkipped` gets the counts, by reason, of linked guardians the family rule left out. */
  async families(n: NoticeEntity, context: RequestContext, onSkipped?: (skipped: SkippedRecipients) => void): Promise<NoticeFamilyMember[]> {
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const filtered = !!(n.gradeLevels || n.sectionIds || n.tagIds || n.groupIds);

    const targeted = new Set<string>();
    if ((n.tagIds || n.groupIds) && n.audienceGen) {
      const rows = await queryEveryPage<NoticeAudienceEntity>(async (startKey, pageSize) => {
        const r = await this.ddb.query<NoticeAudienceEntity>(client, tenantId, EntityKeyBuilder.noticeAudiencePrefix(n.schoolId, n.noticeId), undefined, undefined, undefined, pageSize, startKey);
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }, 100);
      for (const row of rows) if (row.gen === n.audienceGen) targeted.add(row.studentId);
    }

    const inSections = new Set<string>();
    if (n.sectionIds?.length) {
      const today = localIsoDate(await this.identity.getTenantTimezone(context));
      for (const sectionId of n.sectionIds) {
        const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
          const r = await this.ddb.query<SectionEnrollment>(client, tenantId, `SEC_ENROLL#${n.schoolId}#${sectionId}#`, undefined, undefined, undefined, pageSize, startKey);
          return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
        }, 100);
        for (const e of rows) {
          const began = (e.beginDate ?? e.enrolledAt)?.slice(0, 10);
          if (e.isActive !== false && (!began || began <= today)) inSections.add(e.studentId);
        }
      }
    }

    const students = await queryEveryPage<Student>(async (startKey, pageSize) => {
      const r = await this.ddb.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, n.schoolId), 'STUDENT#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'STUDENT' }, undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 500);

    const out = new Map<string, NoticeFamilyMember>();
    const add = (party: string, kind: NoticeFamilyMember['kind'], userId: string, name: string, student: { studentId: string; name: string }) => {
      const m = out.get(party) ?? { party, kind, userId, name, students: [] };
      if (!m.name && name) m.name = name;
      if (!m.students.some((s) => s.studentId === student.studentId)) m.students.push(student);
      out.set(party, m);
    };
    const reached = students.filter((s) => !filtered
      || targeted.has(s.studentId) || inSections.has(s.studentId)
      || (!!n.gradeLevels && !!s.currentGradeLevel && n.gradeLevels.includes(s.currentGradeLevel)));
    for (const s of reached) {
      if (!studentIsCurrent(s, n.schoolId)) continue;
      const child = { studentId: s.studentId, name: fullName(s.firstName, s.lastName) };
      for (const g of readingGuardians(s)) if (guardianMayReceive(g)) add(`guardian:${g.userId}`, 'guardian', g.userId, fullName(g.firstName, g.lastName), child);
      if (s.portalUserId) add(`student:${s.studentId}`, 'student', s.portalUserId, child.name, child);
    }
    onSkipped?.(skippedRecipients(reached, n.schoolId));
    return [...out.values()].sort((a, b) => (a.party < b.party ? -1 : a.party > b.party ? 1 : 0));
  }
}
