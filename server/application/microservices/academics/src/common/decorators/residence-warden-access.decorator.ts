import { SetMetadata } from '@nestjs/common';
import type { RequestContext } from '../entities/base.entity';

export const RESIDENCE_WARDEN_ACCESS_KEY = 'acad:residenceWardenAccess';

/** Provided by the residential module; other modules leave it out, so the grant never applies there. */
export const RESIDENCE_WARDEN_AUTHORITY = Symbol('RESIDENCE_WARDEN_AUTHORITY');

export interface ResidenceWardenAuthority {
  /** Whether the caller keeps at least one residence at the school. The service then limits the write to those residences. */
  grants(context: RequestContext, schoolId: string): Promise<boolean>;
}

/**
 * #1947: a warden (staff assigned to a residence) may make this request although
 * their role lacks the `@RequirePermission`. PermissionGuard consults it only
 * after the permission check said no; the residential services bind it
 * to the warden's own residences.
 */
export const ResidenceWardenAccess = () => SetMetadata(RESIDENCE_WARDEN_ACCESS_KEY, true);
