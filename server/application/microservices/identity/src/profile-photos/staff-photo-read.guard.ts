import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';

/**
 * Reading a staff photo: TenantAdmin, the staff member themself (verified via
 * reciprocal `STAFF.userId` ↔ `USER.staffId` link), or whoever may read staff
 * records (StaffReadGuard, the guard on `GET /staff/:staffId`).
 */
@Injectable()
export class StaffPhotoReadGuard implements CanActivate {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly staffRead: StaffReadGuard,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;
    const staffId: string | undefined = req.params?.staffId;
    if (user?.userId && staffId) {
      const jwtToken = (req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
      const client = await this.dynamoDBClient.getClient(user.tenantId, jwtToken);
      const staff = await this.dynamoDBClient.getItem<Staff>(client, user.tenantId, StaffKeyBuilder.staff(staffId), true);
      if (staff?.userId && staff.userId === user.userId) {
        const account = await this.dynamoDBClient.getItem<User>(client, user.tenantId, EntityKeyBuilder.user(user.userId), true);
        if (account?.staffId === staffId) return true;
      }
    }
    return this.staffRead.canActivate(context);
  }
}
