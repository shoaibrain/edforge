import { localIsoDate } from '@app/common-utils';
import type { RequestContext } from '../entities';
import type { IdentityClientService } from './identity-client.service';

/** Today where the school is, as `YYYY-MM-DD`; UTC when the time zone cannot be read. */
export async function schoolDay(identityClient: IdentityClientService, context: RequestContext, now = new Date()): Promise<string> {
  return localIsoDate(await identityClient.getTenantTimezone(context), now);
}
