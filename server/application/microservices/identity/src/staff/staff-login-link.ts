import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { RequestContext } from '../common/entities/base.entity';
import type { RoleAssignment, RoleGrant } from '../common/entities/role-assignment.entity';
import type { Staff } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { peopleAuditRow, userAuditTarget } from '../common/services/people-audit.service';
import { queryEveryPage } from '../common/services/query-pages';
import { liveGrants } from '../roles/role-sync.service';

export interface RolesBeforeJoin {
  schoolId: string;
  grants: RoleGrant[];
}

type Photo = Pick<Staff, 'photoKey' | 'photoVersion'>;

/** The photo a join copied onto one side, and what that side held before. */
export interface JoinPhoto {
  side: 'staff' | 'user';
  was: Photo;
  copied: string;
}

/** The login's school roles before a join: the role sync that follows rewrites staff and legacy grants. */
export async function rolesBeforeJoin(db: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, userId: string): Promise<RolesBeforeJoin[]> {
  const rows = await queryEveryPage<RoleAssignment>(
    db, client, tenantId, `USER#${userId}#ROLE#`, 'entityType = :entityType', { ':entityType': 'ROLE_ASSIGNMENT' }, 500, true,
  );
  return rows.map((row) => ({ schoolId: row.schoolId, grants: liveGrants(row) }));
}

/** What an unlink has to put back. */
export function joinSnapshot(before: { userId: string | null; staffId: string | null; roles: RolesBeforeJoin[] }, photo?: JoinPhoto) {
  return {
    ...before,
    ...(photo && {
      photoSide: photo.side,
      photoKey: photo.was.photoKey ?? null,
      photoVersion: photo.was.photoVersion ?? null,
      copiedPhotoKey: photo.copied,
    }),
  };
}

/** The audit row of a join, written with it. */
export function staffLoginLinkedRow(context: RequestContext, staffId: string, user: Pick<User, 'userId'>, before: ReturnType<typeof joinSnapshot>) {
  return peopleAuditRow(context, {
    action: 'STAFF_LOGIN_LINKED',
    target: userAuditTarget(user.userId).target,
    subject: { userId: user.userId, staffId },
    before,
    after: { userId: user.userId, staffId },
  });
}
