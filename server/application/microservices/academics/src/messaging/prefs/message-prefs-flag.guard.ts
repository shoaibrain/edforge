import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';

/** #1798 — the message preference and push routes 404 unless acadMessagePrefs is on for the caller's tenant. */
@Injectable()
export class MessagePrefsFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest<{ user?: { tenantId?: unknown } }>().user;
    if (user && typeof user.tenantId === 'string' && user.tenantId && (await academicFlagOn('acadMessagePrefs', user.tenantId))) return true;
    throw new NotFoundException('Cannot find resource');
  }
}
