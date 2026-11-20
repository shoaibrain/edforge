import type { LocalSubjectReplacement } from '@aibrains/shared-types';
import type { BaseEntity } from './base.entity';

/**
 * ACAD-2.B08 (#1256.2): a school's settings layered over its archetype's
 * curriculum. One row per school, academics-owned.
 * - PK: tenantId (bare UUID)
 * - SK: CURRICULUM_SETTINGS#{schoolId}
 */
export interface CurriculumSettings extends BaseEntity {
  entityType: 'CURRICULUM_SETTINGS';
  schoolId: string;
  localSubjectReplacement: LocalSubjectReplacement | null;
}

export const curriculumSettingsKey = (schoolId: string): string => `CURRICULUM_SETTINGS#${schoolId}`;
