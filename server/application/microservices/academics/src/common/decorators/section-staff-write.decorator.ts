import { SetMetadata } from '@nestjs/common';

export const SECTION_STAFF_WRITE_KEY = 'acad:sectionStaffWrite';

/**
 * ACAD-4.B01 (ADR-05): staff on the classroom the request names (`sectionId`
 * in the path, query or body) may make this write when their role lacks the
 * `@RequirePermission`. PermissionGuard applies it under `acadSectionStaffWrite`.
 */
export const SectionStaffWrite = () => SetMetadata(SECTION_STAFF_WRITE_KEY, true);
