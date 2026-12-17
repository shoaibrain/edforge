import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { messagingOn } from './messaging-common';

/**
 * #1628 keeps absence texts out of V1. These routes are not in the API spec, but
 * API Gateway forwards the whole /messages prefix, so the app must hide them
 * itself: every route 404s unless acadAbsenceTexts is on for the caller's
 * tenant. 404, not 403, so the flag state is not probeable.
 */
@Injectable()
export class AbsenceTextsFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const tenantId: unknown = context.switchToHttp().getRequest<{ user?: { tenantId?: unknown } }>().user?.tenantId;
    if (typeof tenantId === 'string' && tenantId && (await messagingOn('acadAbsenceTexts', tenantId))) return true;
    throw new NotFoundException('Cannot find resource');
  }
}
