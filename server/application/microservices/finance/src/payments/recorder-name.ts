import type { RequestContext } from '../common/entities/base.entity';
import type { IdentityClientService } from '../common/services/identity-client.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The receipt's "Recorded By" name. `paidBy` is the user who entered the
 * payment: an id (looked up) or, on old rows, a name. Empty when unknown,
 * never the student's name and never the id.
 */
export async function recorderName(
  identityClient: Pick<IdentityClientService, 'getUserDisplayName'>,
  paidBy: string | null | undefined,
  context: RequestContext,
): Promise<string> {
  const value = paidBy?.trim() ?? '';
  if (!UUID.test(value)) return value;
  return (await identityClient.getUserDisplayName(value, context).catch(() => null))?.trim() ?? '';
}
