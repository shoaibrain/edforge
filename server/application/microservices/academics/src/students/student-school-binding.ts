import { Logger, NotFoundException } from '@nestjs/common';
import { flag, flaggedRefusal } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

export const STUDENT_SCHOOL_BINDING_METRIC = 'StudentSchoolBindingRefusal';

/**
 * Flag `studentRecordSchoolBinding` (academics; CORE-1.B05/B06, SEC-06/16).
 *
 * PermissionGuard authorises per-student reads against the `schoolId` query
 * parameter, but the reads then key on the student id alone, so a role at
 * school A plus `?schoolId=A` read any student of school B. This binds the
 * read to the student's own school: unless the caller is TenantAdmin, the
 * student must exist in the caller's tenant with `primarySchoolId` equal to the
 * guard school, or the read is a 404 (in `enforce`).
 */
export async function assertStudentAtGuardSchool(
  ddb: DynamoDBClientService,
  context: RequestContext,
  studentId: string,
  guardSchoolId: string | undefined,
  route: string,
  logger: Logger,
): Promise<void> {
  const mode = await flag('academics', 'studentRecordSchoolBinding');
  if (mode === 'off' || context.role === 'TenantAdmin') return;

  const client = await ddb.getClient(context.tenantId, context.jwtToken);
  const student = await ddb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
  if (student && guardSchoolId && student.primarySchoolId === guardSchoolId) return;

  const reason = student ? 'other-school' : 'not-found';
  const refuse = flaggedRefusal(mode, STUDENT_SCHOOL_BINDING_METRIC, { Route: route, Reason: reason });
  logger.warn(
    `studentRecordSchoolBinding=${mode}: ${refuse ? 'refused' : 'would refuse'} ${route} reason=${reason} userId=${context.userId} studentId=${studentId} guardSchoolId=${guardSchoolId}`,
  );
  if (refuse) throw new NotFoundException(`Student ${studentId} not found`);
}
