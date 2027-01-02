/**
 * "Is this the same person?" — which existing records could be the human that a
 * create is about to add. Pure: the caller reads the records and asks the admin.
 */
export type MatchReason = 'email' | 'phone' | 'name_birth_date' | 'staff_code' | 'name' | 'unnamed_login';

export interface PersonFacts {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  birthDate?: string;
  staffCode?: string;
}

export interface ExistingRecord extends PersonFacts {
  kind: 'staff' | 'login';
  id: string;
  /** For a staff record, the login it has; for a login, the staff record it has. */
  linkedId?: string;
  archived?: boolean;
  /** A staff record's schools: who besides an account admin may be shown it. */
  schoolIds?: string[];
}

export interface SamePersonCandidate extends ExistingRecord {
  matchedOn: MatchReason[];
}

const words = (v: string | undefined) => (v ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();

/** The last ten digits, so that a country code does not hide a match. Too short to tell anyone apart is no number. */
const digits = (v: string | undefined) => {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length >= 7 ? d.slice(-10) : '';
};

const fullName = (p: PersonFacts) => (words(p.firstName) && words(p.lastName) ? `${words(p.firstName)}|${words(p.lastName)}` : '');

const nameAndBirth = (p: PersonFacts) =>
  words(p.firstName) && words(p.lastName) && p.birthDate ? `${words(p.firstName)}|${words(p.lastName)}|${p.birthDate.slice(0, 10)}` : '';

/** Each way two records are compared: equal non-empty values match. */
const KEYS: Array<[Exclude<MatchReason, 'name' | 'unnamed_login'>, (p: PersonFacts) => string]> = [
  ['email', (p) => words(p.email)],
  ['phone', (p) => digits(p.phone)],
  ['name_birth_date', nameAndBirth],
  ['staff_code', (p) => words(p.staffCode)],
];

/** The values a create is compared on; two creates that share one must not run at once. */
export function matchKeys(subject: PersonFacts): string[] {
  return KEYS.flatMap(([reason, key]) => (key(subject) ? [`${reason}:${key(subject)}`] : []));
}

/**
 * The records the admin has to answer for, archived ones included. A login with
 * no staff record has no birth date, so its name alone is a match; one with no
 * name either (a school's first admin) is always offered. A login and the staff record that holds it are one answer,
 * given on the staff record.
 */
export function samePersonCandidates(subject: PersonFacts, records: ExistingRecord[]): SamePersonCandidate[] {
  const found = records.map((record): SamePersonCandidate => {
    const matchedOn: MatchReason[] = KEYS.flatMap(([reason, key]) => (key(subject) && key(subject) === key(record) ? [reason] : []));
    if (record.kind === 'login' && !record.linkedId) {
      if (fullName(subject) && fullName(subject) === fullName(record)) matchedOn.push('name');
      if (!words(record.firstName) && !words(record.lastName)) matchedOn.push('unnamed_login');
    }
    return { ...record, matchedOn };
  }).filter((c) => c.matchedOn.length > 0);

  const staff = new Map(found.filter((c) => c.kind === 'staff').map((c) => [c.id, c]));
  return found.filter((c) => {
    const holder = c.kind === 'login' && c.linkedId ? staff.get(c.linkedId) : undefined;
    if (!holder) return true;
    holder.matchedOn = [...new Set([...holder.matchedOn, ...c.matchedOn])];
    return false;
  });
}
