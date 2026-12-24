import { SetMetadata } from '@nestjs/common';
import type { RequiredPermission } from '@app/auth/decorators/require-permission.decorator';

export const ALSO_PERMIT_KEY = 'acad:alsoPermit';

export type AlternativePermission = Pick<RequiredPermission, 'resource' | 'action'>;

/**
 * A second permission that also opens the route when the caller lacks the
 * `@RequirePermission` one. PermissionGuard asks identity for it only after
 * the main check said no; the service still binds what the caller may touch.
 */
export const AlsoPermit = (permission: AlternativePermission) => SetMetadata(ALSO_PERMIT_KEY, permission);
