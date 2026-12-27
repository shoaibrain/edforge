import { ConflictException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { liveGrants } from '../../roles/role-sync.service';
import type { RoleAssignment } from '../entities/role-assignment.entity';
import type { User } from '../entities/user.entity';
import type { DynamoDBClientService } from './dynamodb-client.service';

/** A student's own login: the account holds student access and nothing else. */
export async function isStudentOnlyLogin(
  ddb: Pick<DynamoDBClientService, 'query'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  user: User,
): Promise<boolean> {
  if (user.globalRole !== 'TenantUser' || user.staffId) return false;
  const rows = await ddb.query<RoleAssignment>(client, tenantId, `USER#${user.userId}#ROLE#`);
  const grants = rows.items.flatMap(liveGrants);
  return grants.every((g) => g.role === 'Student') && (grants.length > 0 || !!user.studentLoginFor);
}

export function emailIsStudentLogin(): ConflictException {
  return new ConflictException({ code: 'EMAIL_IS_STUDENT_LOGIN', message: 'This email is a student\'s login. Use a different email.' });
}
