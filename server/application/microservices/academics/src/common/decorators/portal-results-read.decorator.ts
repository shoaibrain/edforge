import { SetMetadata } from '@nestjs/common';

export const PORTAL_RESULTS_READ_KEY = 'acad:portalResultsRead';

/**
 * With `acadResultsRead` on, a Parent, Student or Teacher without
 * `result-cards:view` may read published cards on this GET route.
 * PermissionGuard puts their scope on the request; PortalResultsService keeps
 * them to their own child, themselves, or the class they are class teacher of.
 */
export const PortalResultsRead = () => SetMetadata(PORTAL_RESULTS_READ_KEY, true);
