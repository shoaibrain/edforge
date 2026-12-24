import type { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';

/**
 * Whether the school still lets this role run its notice board ("Who can do what").
 * Identity holds the answer and its switch. An identity that does not know the
 * question yet answers without SCHOOL_ANSWER, so the role rule stands.
 */
export async function schoolLetsManageNotices(identity: IdentityClientService, schoolId: string, role: string, context: RequestContext): Promise<boolean> {
  if (role === 'TenantAdmin') return true;
  const check = await identity.checkPermission(context.userId, 'school-notices', 'view', schoolId, context);
  return check.allowed || !(check.reason === 'SCHOOL_ANSWER' || check.reason?.startsWith('Permission check unavailable'));
}
