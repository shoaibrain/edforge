import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { FamilyEntity, FamilyMemberEntity } from '../common/entities/family.entity';
import type { StudentContactEntity } from '../common/entities/contact.entity';
import { isEnrolled } from '../enrollment/enrollment-counts';

/** The year's students enrolled on `asOf`: enrolled, not a test record, no exit on or before `asOf`. */
export function enrolledStudentIds(enrollments: Enrollment[], asOf: string): Set<string> {
  const ids = new Set<string>();
  for (const e of enrollments) {
    if (e.isTestRecord || !isEnrolled(e.status)) continue;
    const exit = e.exitWithdrawDate ?? e.withdrawalDate ?? e.endDate;
    if (exit && exit <= asOf) continue;
    ids.add(e.studentId);
  }
  return ids;
}

/**
 * An emergency contact who is neither primary nor a legal guardian (a
 * grandparent listed for cousins) does not make two children one household.
 */
function joinsHousehold(a: StudentContactEntity): boolean {
  if (a.isActive === false || a.endDate) return false;
  return !(a.isEmergencyContact && !a.isPrimary && !a.isLegalGuardian);
}

/**
 * #2404 — the households of the enrolled students: two students are one
 * household when they are in the same active family group or share a Contact
 * (StudentContactAssociation); a student linked to nobody is a household of one.
 */
export function countHouseholds(
  students: Set<string>,
  associations: StudentContactEntity[],
  members: FamilyMemberEntity[],
  activeFamilyIds: Set<string>,
): number {
  const parent = new Map<string, string>();
  for (const id of students) parent.set(id, id);
  const root = (id: string): string => {
    let r = id;
    while (parent.get(r) !== r) r = parent.get(r)!;
    for (let n = id; n !== r; ) { const next = parent.get(n)!; parent.set(n, r); n = next; }
    return r;
  };
  let households = students.size;
  const anchor = new Map<string, string>();
  const join = (group: string, studentId: string) => {
    if (!parent.has(studentId)) return;
    const first = anchor.get(group);
    if (first === undefined) { anchor.set(group, studentId); return; }
    const a = root(first);
    const b = root(studentId);
    if (a !== b) { parent.set(b, a); households--; }
  };
  for (const a of associations) if (joinsHousehold(a)) join(`contact:${a.contactId}`, a.studentId);
  for (const m of members) if (activeFamilyIds.has(m.familyId)) join(`family:${m.familyId}`, m.studentId);
  return households;
}

/** Every page of the school's active families, the tenant's family member rows and its student-contact associations. */
export async function readHouseholdLinks(
  ddb: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
): Promise<{ associations: StudentContactEntity[]; members: FamilyMemberEntity[]; activeFamilyIds: Set<string> }> {
  const tenantRows = <T>(prefix: string) => queryEveryPage<T>(async (startKey, pageSize) => {
    const r = await ddb.query<T>(client, tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
    return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
  }, 1000);
  const [associations, members, families] = await Promise.all([
    tenantRows<StudentContactEntity>('STUDENT_CONTACT#'),
    tenantRows<FamilyMemberEntity>('FAMILY_MEMBER#'),
    queryEveryPage<FamilyEntity>(async (startKey, pageSize) => {
      const r = await ddb.queryGSI<FamilyEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), 'FAMILY#', 'begins_with', 'isActive = :isActive', { ':isActive': true },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }),
  ]);
  return { associations, members, activeFamilyIds: new Set(families.map((f) => f.familyId)) };
}
