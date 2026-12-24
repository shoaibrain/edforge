import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';

/** #2359 — the fee reminder delivery route 404s unless acadFeeReminders is on for the caller's tenant. */
@Injectable()
export class FeeRemindersFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest<{ user?: { tenantId?: unknown } }>().user;
    if (user && typeof user.tenantId === 'string' && user.tenantId && (await academicFlagOn('acadFeeReminders', user.tenantId))) return true;
    throw new NotFoundException('Cannot find resource');
  }
}
