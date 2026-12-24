import { academicFlagOn, decide, type SchoolAnswers } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { effectiveSchoolRoles, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { matchesPermission } from '../common/utils/permission-matcher';

export const accessChoicesKey = (schoolId: string): string => `SCHOOL#${schoolId}#ACCESS_CHOICES`;

/** The school's stored answers; none while the switch is off, so every check keeps today's behaviour. */
export async function schoolAnswers(
  db: DynamoDBClientService,
  client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
  context: { tenantId: string },
  schoolId: string,
): Promise<SchoolAnswers> {
  if (!(await academicFlagOn('acadSchoolAccessChoices', context.tenantId))) return {};
  const row = await db.getItem<{ answers?: SchoolAnswers }>(client, context.tenantId, accessChoicesKey(schoolId));
  return row?.answers ?? {};
}

type RoleRow = Pick<RoleAssignment, 'role' | 'roles' | 'permissionOverrides'>;

/**
 * The role row with the school's answers written as overrides, so every permission read agrees.
 * A person's own override on the same action wins over the school's answer.
 */
export function withSchoolAnswers<T extends RoleRow>(row: T, answers: SchoolAnswers): T {
  if (answers.results === undefined) return row;
  const { allowed } = decide('results', { isTenantAdmin: false, roles: effectiveSchoolRoles(row) }, answers, { moneyApprovals: false });
  const own = row.permissionOverrides ?? [];
  const untouched = (action: string) => !own.some((o) => matchesPermission(`${o.resource}:${o.action}`, 'result-cards', action));
  const added: NonNullable<RoleRow['permissionOverrides']> = [];
  if (untouched('publish')) added.push({ resource: 'result-cards', action: 'publish', effect: allowed ? 'allow' : 'deny' });
  // `manage` schedules a publication; the answer only ever takes it away.
  if (!allowed && untouched('manage')) added.push({ resource: 'result-cards', action: 'manage', effect: 'deny' });
  return { ...row, permissionOverrides: [...own, ...added] };
}

/** Asked by academics, which cannot read identity's switch. It only ever takes the notice board away. */
export const SCHOOL_NOTICES = 'school-notices';

export function noticesAllowed(row: RoleRow, answers: SchoolAnswers): { allowed: boolean; reason?: string } {
  if (answers.notices === undefined) return { allowed: true };
  const { allowed } = decide('notices', { isTenantAdmin: false, roles: effectiveSchoolRoles(row) }, answers, { moneyApprovals: false });
  return allowed ? { allowed } : { allowed, reason: 'SCHOOL_ANSWER' };
}
