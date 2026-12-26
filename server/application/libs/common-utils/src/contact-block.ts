import { normalizeSearch } from './query-matches';

/**
 * "No contact" is stored on one child's guardian entry, so a reader of only that child misses a mark held on a
 * brother's or sister's record: build this from every student record in the tenant. A login belongs to a marked person
 * when an entry of theirs shares the marked entry's login, contact record or email, or its number and name together
 * (the same person typed twice). A number alone is not a person; it is not dialled or texted for anyone.
 */
export interface ContactGuardian {
  userId?: string;
  contactId?: string;
  email?: string;
  phone?: string;
  alternatePhone?: string;
  firstName?: string;
  lastName?: string;
  contactRestricted?: boolean;
}

export interface ContactBlock {
  login(userId: string | undefined): boolean;
  number(phone: string | undefined): boolean;
  /** Whether a guardian entry, with or without a login yet, is a marked person. */
  person(g: ContactGuardian): boolean;
}

const tail = (phone: string | undefined) => {
  const digits = phone?.replace(/\D/g, '');
  return digits && digits.length >= 7 ? digits.slice(-8) : undefined;
};
const email = (g: ContactGuardian) => g.email?.trim().toLowerCase();
/** One key per number on the entry, together with the name on it. */
const namedNumbers = (g: ContactGuardian): string[] => {
  const name = normalizeSearch(`${g.firstName ?? ''} ${g.lastName ?? ''}`);
  return name ? [tail(g.phone), tail(g.alternatePhone)].filter(Boolean).map((n) => `${n}|${name}`) : [];
};

export function contactBlockOf(guardians: ContactGuardian[]): ContactBlock {
  const marked = guardians.filter((g) => g.contactRestricted);
  const contacts = new Set(marked.map((g) => g.contactId).filter(Boolean));
  const logins = new Set(marked.map((g) => g.userId).filter(Boolean));
  const emails = new Set(marked.map(email).filter(Boolean));
  const people = new Set(marked.flatMap(namedNumbers));
  for (const g of guardians) {
    if (!g.userId) continue;
    if ((g.contactId && contacts.has(g.contactId)) || emails.has(email(g)) || namedNumbers(g).some((k) => people.has(k))) logins.add(g.userId);
  }
  const numbers = new Set(marked.flatMap((g) => [tail(g.phone), tail(g.alternatePhone)]).filter(Boolean));

  const login = (userId: string | undefined) => !!userId && logins.has(userId);
  const number = (phone: string | undefined) => numbers.has(tail(phone));

  return {
    login,
    number,
    person: (g) => !!g.contactRestricted || login(g.userId) || contacts.has(g.contactId) || emails.has(email(g)) || number(g.phone),
  };
}
