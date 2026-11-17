import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { flag, flaggedRefusal } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

export const SCHOOL_BINDING_VIOLATION_METRIC = 'SchoolBindingViolation';

/**
 * Flag `studentWriteSchoolBinding` (academics; CORE-3.B01, XM-01). Runs after
 * PermissionGuard, which authorises the school it finds first in params, then
 * query, then body. A write is bound to that school: a body `schoolId` that
 * names another school is 400 SCHOOL_MISMATCH, and a write to an existing
 * student of another school is 403 STUDENT_OTHER_SCHOOL. TenantAdmin is exempt.
 * An unknown student id is left to the handler's 404.
 */
@Injectable()
export class StudentWriteSchoolGuard implements CanActivate {
  private readonly logger = new Logger(StudentWriteSchoolGuard.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const mode = await flag('academics', 'studentWriteSchoolBinding');
    if (mode === 'off') return true;

    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;

    const guardSchool: string | undefined = req.params?.schoolId || req.query?.schoolId || req.body?.schoolId;
    const bodySchool: string | undefined = req.body?.schoolId;
    let violation: 'SCHOOL_MISMATCH' | 'STUDENT_OTHER_SCHOOL' | undefined;
    if (bodySchool && guardSchool && bodySchool !== guardSchool) {
      violation = 'SCHOOL_MISMATCH';
    } else if (req.params?.id) {
      const jwt = req.headers?.authorization?.replace('Bearer ', '') || '';
      const client = await this.dynamoDBClient.getClient(user.tenantId, jwt);
      const student = await this.dynamoDBClient.getItem<Student>(client, user.tenantId, EntityKeyBuilder.student(req.params.id));
      if (student && student.primarySchoolId !== guardSchool) violation = 'STUDENT_OTHER_SCHOOL';
    }
    if (!violation) return true;

    const refuse = flaggedRefusal(mode, SCHOOL_BINDING_VIOLATION_METRIC, { Kind: violation });
    this.logger.warn(
      `studentWriteSchoolBinding=${mode}: ${refuse ? 'refused' : 'would refuse'} ${violation} userId=${user.userId} guardSchool=${guardSchool} studentId=${req.params?.id ?? '-'}`,
    );
    if (!refuse) return true;
    if (violation === 'SCHOOL_MISMATCH') {
      throw new BadRequestException({ code: 'SCHOOL_MISMATCH', message: 'The body schoolId does not match the school this request is authorised for' });
    }
    throw new ForbiddenException({ code: 'STUDENT_OTHER_SCHOOL', message: 'This student belongs to another school' });
  }
}
