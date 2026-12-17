import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';

/**
 * #1798 — the system-message routes 404 unless acadSystemMessages is on for
 * the caller's tenant. 404, not 403, so the flag state is not probeable.
 */
@Injectable()
export class SystemMessagesFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest<{ user?: { tenantId?: unknown } }>().user;
    if (user && typeof user.tenantId === 'string' && user.tenantId && (await academicFlagOn('acadSystemMessages', user.tenantId))) return true;
    throw new NotFoundException('Cannot find resource');
  }
}
