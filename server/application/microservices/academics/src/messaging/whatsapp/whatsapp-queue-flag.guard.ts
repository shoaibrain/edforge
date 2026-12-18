import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';

/** #1798 — the WhatsApp tap queue routes 404 unless acadWhatsappQueue is on for the caller's tenant. */
@Injectable()
export class WhatsappQueueFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest<{ user?: { tenantId?: unknown } }>().user;
    if (user && typeof user.tenantId === 'string' && user.tenantId && (await academicFlagOn('acadWhatsappQueue', user.tenantId))) return true;
    throw new NotFoundException('Cannot find resource');
  }
}
