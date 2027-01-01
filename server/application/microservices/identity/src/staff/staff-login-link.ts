import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { RequestContext } from '../common/entities/base.entity';
import type { RoleAssignment } from '../common/entities/role-assignment.entity';
import type { Staff } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { peopleAuditRow, roleAuditSnapshot, userAuditTarget } from '../common/services/people-audit.service';
import { queryEveryPage } from '../common/services/query-pages';

type Photo = Pick<Staff, 'photoKey' | 'photoVersion'>;

const photoOf = ({ photoKey, photoVersion }: Photo) => ({ photoKey: photoKey ?? null, photoVersion: photoVersion ?? null });

/** The login's school roles before a join: the role sync that follows rewrites staff and legacy grants. */
export async function rolesBeforeJoin(db: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, userId: string) {
  const rows = await queryEveryPage<RoleAssignment>(
    db, client, tenantId, `USER#${userId}#ROLE#`, 'entityType = :entityType', { ':entityType': 'ROLE_ASSIGNMENT' }, 500, true,
  );
  return rows.map((row) => ({ schoolId: row.schoolId, ...roleAuditSnapshot(row) }));
}

/** The audit row of a join, written with it. `before` is what an unlink has to put back. */
export function staffLoginLinkedRow(
  context: RequestContext,
  staffId: string,
  user: User,
  before: { userId: string | null; staffId: string | null; roles: Awaited<ReturnType<typeof rolesBeforeJoin>> },
  photo?: { side: 'staff' | 'user'; was: Photo },
) {
  return peopleAuditRow(context, {
    action: 'STAFF_LOGIN_LINKED',
    target: userAuditTarget(user.userId).target,
    subject: { userId: user.userId, staffId },
    before: { ...before, ...(photo && { photoSide: photo.side, ...photoOf(photo.was) }) },
    after: { userId: user.userId, staffId },
  });
}
