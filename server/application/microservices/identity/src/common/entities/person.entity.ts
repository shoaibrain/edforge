import type { BaseEntity } from './base.entity';

/**
 * One human in one school account, as Ed-Fi has Person: an id and its source.
 * It holds no name or other fact. Those stay on the role records, which this
 * row joins: a login and a staff record that belong to the same human carry the
 * same `personId`. Written only by `personLink`.
 */
export interface Person extends BaseEntity {
  entityType: 'PERSON';
  personId: string;
  /** Ed-Fi Person: the system the id comes from. */
  sourceSystem: 'edforge';

  /** At most one of each per person. */
  userId?: string;
  staffId?: string;
}
