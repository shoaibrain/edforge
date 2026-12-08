import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';

/**
 * Reading a staff photo: TenantAdmin, the staff member themself (through
 * their linked login), or whoever may read staff records (StaffReadGuard,
 * the guard on `GET /staff/:staffId`).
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
      const staff = await this.dynamoDBClient.getItem<Staff>(client, user.tenantId, StaffKeyBuilder.staff(staffId));
      if (staff?.userId && staff.userId === user.userId) return true;
    }
    return this.staffRead.canActivate(context);
  }
}
