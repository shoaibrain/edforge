/**
 * #1934 follow-up — attendance devices (RFID card readers, fingerprint or face
 * terminals, QR stations): keys and rules, with no framework imports.
 *
 * The product is device-ready without owning any hardware: a school registers
 * each device and gets a device key once; a bridge (a gate phone, a school PC
 * or a vendor adapter) relays the device's events with that key. A card UID or
 * a terminal's enrolment number is mapped to one student or staff member.
 *
 * Biometric data never reaches EdForge: a terminal keeps its own templates and
 * sends only its enrolment number (`biometric_id`), which is mapped here like
 * a card number. A device key is stored only as its SHA-256 hash.
 *
 * Rows in the tenant's partition of the academics table; no index:
 * - `DEVICE#{schoolId}#{deviceId}`: the device, its accepted credential kinds and key hash;
 * - `DEVICE_CRED#{schoolId}#{kind}#{value}`: who a card or enrolment number belongs to (unique per school);
 * - `DEVICE_CRED_OF#{schoolId}#{personType}#{personId}#{kind}#{value}`: the same, listed by person;
 * - `DEVICE_PUNCH#{schoolId}#{date}#{personType}#{personId}`: a person's first arrival and last exit
 *   read on a school day (the school's own date), kept for {@link PUNCH_RETENTION_DAYS} days.
 *
 * A punch is the device's raw log, not the attendance record: a student's
 * arrival also becomes their roll-call mark; a staff member's day (hajiri) is
 * still confirmed by the principal in identity, who can read the punches.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

export const DeviceKeys = {
  device: (schoolId: string, deviceId: string) => `DEVICE#${schoolId}#${deviceId}`,
  devicePrefix: (schoolId: string) => `DEVICE#${schoolId}#`,
  credential: (schoolId: string, kind: CredentialKind, value: string) => `DEVICE_CRED#${schoolId}#${kind}#${value}`,
  credentialOf: (schoolId: string, personType: PersonType, personId: string, kind: CredentialKind, value: string) =>
    `DEVICE_CRED_OF#${schoolId}#${personType}#${personId}#${kind}#${value}`,
  credentialsOfPrefix: (schoolId: string, personType: PersonType, personId: string) => `DEVICE_CRED_OF#${schoolId}#${personType}#${personId}#`,
  punch: (schoolId: string, date: string, personType: PersonType, personId: string) => `DEVICE_PUNCH#${schoolId}#${date}#${personType}#${personId}`,
  punchPrefix: (schoolId: string, date: string, personType: PersonType) => `DEVICE_PUNCH#${schoolId}#${date}#${personType}#`,
};

/** About 13 months: the raw reads outlive the school year they explain, then expire. */
export const PUNCH_RETENTION_DAYS = 400;

export function punchExpiry(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000) + PUNCH_RETENTION_DAYS * 86_400;
}

export const CREDENTIAL_KINDS = ['rfid_card', 'biometric_id', 'qr'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];
/** Kinds a school maps by hand; a QR code names its student itself (`edforge:student:<id>`). */
export const MAPPED_KINDS = ['rfid_card', 'biometric_id'] as const;
export type MappedKind = (typeof MAPPED_KINDS)[number];
export type PersonType = 'student' | 'staff';

/**
 * A card UID or enrolment number as stored: upper-case, with the spaces,
 * colons and dashes readers print between bytes removed. Returns undefined
 * when it is not 1 to 64 letters and digits.
 */
export function normaliseCredential(raw: string): string | undefined {
  const value = (raw ?? '').trim().toUpperCase().replace(/[\s:-]+/g, '');
  return /^[A-Z0-9_]{1,64}$/.test(value) ? value : undefined;
}

const KEY_PREFIX = 'edd_';

/** A new device key, shown once; only its hash is stored. */
export function newDeviceKey(): { key: string; hash: string; hint: string } {
  const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { key, hash: hashDeviceKey(key), hint: key.slice(-4) };
}

export function hashDeviceKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Constant-time comparison of a presented key with the stored hash. */
export function deviceKeyMatches(presented: string, storedHash: string | undefined): boolean {
  if (!storedHash || typeof presented !== 'string' || !presented.startsWith(KEY_PREFIX)) return false;
  const a = Buffer.from(hashDeviceKey(presented), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function failedAt(error: unknown, index: number): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
}

/**
 * A device event's save id: the same device and event id always give the same
 * UUID, so a bridge that resends a batch replays each first outcome.
 */
export function deviceEventMutationId(schoolId: string, deviceId: string, eventId: string): string {
  const h = createHash('sha256').update(`device-event|${schoolId}|${deviceId}|${eventId}`, 'utf8').digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The school's own date and HH:MM of an instant. */
export function localDateTime(instant: string, timeZone: string): { date: string; time: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** An event stamped this far in the device's future is refused (a wrong clock). */
export const EVENT_MAX_AHEAD_MS = 5 * 60 * 1000;
