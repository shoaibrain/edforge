import { localIsoDate } from '@app/common-utils';
import type { RequestContext } from '../entities/base.entity';
import type { IdentityClientService } from '../services/identity-client.service';

/** Today in the school's time zone (UTC when it is unknown; never throws). */
export async function schoolToday(
  identityClient: Pick<IdentityClientService, 'getTenantTimezone'> | undefined,
  context: RequestContext,
): Promise<string> {
  return localIsoDate(await Promise.resolve(identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
}
