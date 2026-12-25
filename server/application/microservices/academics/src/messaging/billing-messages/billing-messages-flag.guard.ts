import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';

/** #2360 — the invoice and receipt message routes 404 unless acadBillingMessages is on for the caller's tenant. */
@Injectable()
export class BillingMessagesFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest<{ user?: { tenantId?: unknown } }>().user;
    if (user && typeof user.tenantId === 'string' && user.tenantId && (await academicFlagOn('acadBillingMessages', user.tenantId))) return true;
    throw new NotFoundException('Cannot find resource');
  }
}
