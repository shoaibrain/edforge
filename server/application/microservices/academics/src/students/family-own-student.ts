import { Logger, NotFoundException } from '@nestjs/common';
import type { RequestContext } from '../common/entities/base.entity';
import type { DataScopeService } from '../common/services/data-scope.service';

/**
 * A Student or Parent reads only their own student or linked children. The
 * school binding alone admits any student of the school, so a per-student read
 * needs this as well. Staff scopes are left to the route's own rules.
 * `family` says the caller is one, so the response can leave staff fields out.
 */
export async function assertFamilyOwnStudent(
  dataScope: DataScopeService,
  context: RequestContext,
  studentId: string,
  schoolId: string | undefined,
  route: string,
  logger: Logger,
): Promise<{ family: boolean }> {
  if (context.role === 'TenantAdmin') return { family: false };

  const scope = schoolId ? await dataScope.resolveScope(context.userId, schoolId, context) : undefined;
  if (scope && (scope.type !== 'student' || dataScope.isStudentInScope(scope, studentId))) return { family: scope.type === 'student' };

  logger.warn(`family student read: refused ${route} userId=${context.userId} studentId=${studentId} schoolId=${schoolId}`);
  throw new NotFoundException(`Student ${studentId} not found`);
}
