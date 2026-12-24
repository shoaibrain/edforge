import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { messagingOn } from './messaging-common';

/**
 * #1628 keeps absence texts out of V1. API Gateway forwards the whole /messages
 * prefix, so the app hides them itself: every route 404s unless acadAbsenceTexts
 * is on for the caller's tenant. 404, not 403, so the flag state is not probeable.
 */
@Injectable()
export class AbsenceTextsFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest<{ user?: { tenantId?: unknown } }>().user;
    if (user && typeof user.tenantId === 'string' && user.tenantId && (await messagingOn('acadAbsenceTexts', user.tenantId))) return true;
    throw new NotFoundException('Cannot find resource');
  }
}
