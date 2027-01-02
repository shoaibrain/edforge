import type { BaseEntity } from './base.entity';
import type { StaffTelephone } from './staff.entity';

/** A contact address. The sign-in email belongs to the login, not here. */
export interface PersonEmail {
  address: string;
  type: 'work' | 'home';
}

/**
 * One human in one school account. A login and a staff record that belong to the
 * same human carry the same `personId`, and their name, phone, birth date and
 * photo are copies of this row, written with it (see `personWrite`).
 */
export interface Person extends BaseEntity {
  entityType: 'PERSON';
  personId: string;
  /** Ed-Fi Person: the system the id comes from. */
  sourceSystem: 'edforge';

  firstName: string;
  middleName?: string;
  lastName: string;
  birthDate?: string;
  phone?: string;
  telephones?: StaffTelephone[];
  emails?: PersonEmail[];
  photoKey?: string;
  photoVersion?: string;

  /** The one login and the one staff record that copy this person. */
  userId?: string;
  staffId?: string;
}
