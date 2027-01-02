import type { IdentityClientService } from './services/identity-client.service';
import type { RequestContext } from './entities/base.entity';

/** Who wrote a row, as they were named then: kept so a reader needs no lookup, also after they leave. */
export interface AuthorStamp {
  authorName?: string;
  authorRole?: string;
}

/** Never fails the write: a post without the stamp is named when it is read. */
export async function authorStamp(
  identity: IdentityClientService | undefined,
  context: RequestContext,
  role: () => Promise<string | undefined> | string | undefined,
): Promise<AuthorStamp> {
  const [authorName, authorRole] = await Promise.all([
    Promise.resolve().then(() => identity?.displayNameOf(context.userId, context)).catch(() => undefined),
    Promise.resolve().then(role).catch(() => undefined),
  ]);
  return { ...(authorName && { authorName }), ...(authorRole && { authorRole }) };
}
