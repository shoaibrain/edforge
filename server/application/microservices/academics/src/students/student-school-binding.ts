import { recordIamFailure } from '@app/common-utils';
import { Logger, NotFoundException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

/**
 * CORE-1.B05/B06 (SEC-06/16).
 *
 * PermissionGuard authorises per-student reads against the `schoolId` query
 * parameter, but the reads then key on the student id alone, so a role at
 * school A plus `?schoolId=A` read any student of school B. This binds the
 * read to the student's own school: unless the caller is TenantAdmin, the
 * student must exist in the caller's tenant with `primarySchoolId` equal to the
 * guard school, or the read is a 404.
 */
export async function assertStudentAtGuardSchool(
  ddb: DynamoDBClientService,
  context: RequestContext,
  studentId: string,
  guardSchoolId: string | undefined,
  route: string,
  logger: Logger,
): Promise<void> {
  if (context.role === 'TenantAdmin') return;

  const client = await ddb.getClient(context.tenantId, context.jwtToken);
  const student = await ddb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
  if (student && guardSchoolId && student.primarySchoolId === guardSchoolId) return;

  logger.warn(
    `student school binding: refused ${route} reason=${student ? 'other-school' : 'not-found'} userId=${context.userId} studentId=${studentId} guardSchoolId=${guardSchoolId}`,
  );
  if (student) recordIamFailure('SchoolBindingViolation', 'academics', { route, reason: 'OTHER_SCHOOL_READ' });
  throw new NotFoundException(`Student ${studentId} not found`);
}
