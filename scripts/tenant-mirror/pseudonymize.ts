import { hmacSha256, toHex, utf8 } from './hmac';

/**
 * How a record is treated.
 * - structure: school set-up (years, terms, calendar, bells, rooms, courses, sections).
 *   Strings are kept unless a personal-data rule matches the key.
 * - person: students, staff, guardians, contacts, users, attendance rows, finance rows
 *   that name a payer. Default-deny: a string under a key that is not allowlisted is
 *   dropped, and the key name (never the value) is reported.
 */
export type RecordKind = 'structure' | 'person';

const GIVEN = [
  'Aarav', 'Aayush', 'Abhinav', 'Aditi', 'Akash', 'Alisha', 'Amrit', 'Anjali', 'Anmol', 'Ansu', 'Arpan', 'Asmita',
  'Barsha', 'Bibek', 'Bina', 'Bishal', 'Chandani', 'Deepa', 'Dipesh', 'Elina', 'Garima', 'Gaurav', 'Hari', 'Isha',
  'Jenisha', 'Kabir', 'Kritika', 'Kushal', 'Laxmi', 'Manish', 'Menuka', 'Nabin', 'Niruta', 'Nisha', 'Ojas', 'Pooja',
  'Prabin', 'Pragya', 'Prakash', 'Rachana', 'Rajan', 'Ranjana', 'Reshma', 'Rohit', 'Sabina', 'Sagar', 'Samir', 'Sandhya',
  'Saroj', 'Shreya', 'Sujal', 'Sunita', 'Suraj', 'Swastika', 'Tara', 'Ujjwal', 'Usha', 'Yuvraj', 'Yamuna', 'Zenisha',
];
const FAMILY = [
  'Acharya', 'Adhikari', 'Basnet', 'Bhandari', 'Bhattarai', 'Bista', 'Chaudhary', 'Dahal', 'Dhakal', 'Ghimire', 'Gurung',
  'Joshi', 'Kafle', 'Karki', 'Khadka', 'Koirala', 'Lama', 'Magar', 'Maharjan', 'Neupane', 'Pandey', 'Parajuli', 'Paudel',
  'Pokharel', 'Rai', 'Regmi', 'Sapkota', 'Shahi', 'Shrestha', 'Subedi', 'Tamang', 'Thapa', 'Timilsina', 'Upreti',
];
const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'late', 'shree', 'shri', 'smt', 'sri']);

const NAME_FULL_KEYS = new Set([
  'fullName', 'studentName', 'studentFullName', 'fatherName', 'motherName', 'teacherName', 'displayName', 'guardianName',
  'payerName', 'contactName', 'staffName', 'parentName', 'receivedFrom', 'createdByName', 'updatedByName',
  'recordedByName', 'markedByName', 'principalName', 'collectedByName', 'issuedTo', 'billTo', 'spouseName',
]);
const NAME_GIVEN_KEYS = new Set(['firstName', 'middleName', 'preferredName', 'givenName']);
const NAME_FAMILY_KEYS = new Set(['lastName', 'lastSurname', 'maidenName', 'familyName', 'surname']);
const ID_KEYS = new Set([
  'emisStudentId', 'emisStaffId', 'stateStudentId', 'studentNumber', 'staffUniqueId', 'contactUniqueId', 'studentUniqueId',
  'admissionNumber', 'registrationNumber', 'symbolNumber', 'citizenshipNumber', 'nationalId', 'insurancePolicyNumber',
  'iemisId', 'panNumber', 'nid', 'birthCertificateNumber', 'passportNumber', 'username', 'cognitoUsername', 'sub',
]);
const BIRTH_KEYS = new Set(['birthDate', 'dateOfBirth', 'dob', 'birthDateBs', 'dateOfBirthBs']);
const ADDRESS_KEYS = new Set([
  'street', 'street2', 'streetNumberName', 'apartmentRoomSuiteNumber', 'address', 'addressLine1', 'addressLine2',
  'municipality', 'wardNumber', 'postalCode', 'city', 'tole', 'village', 'permanentAddress', 'temporaryAddress',
]);
const DROP_KEYS = new Set([
  'photoUrl', 'avatarUrl', 'imageUrl', 'uploadUrl', 'signatureUrl', 'documents', 'attachments', 'notes', 'note', 'remarks',
  'comment', 'comments', 'relationshipNote', 'openingBalanceNote', 'allergies', 'medications', 'conditions', 'disabilities',
  'accommodations', 'dietaryRestrictions', 'physicianName', 'physicianPhone', 'insuranceProvider', 'employer', 'occupation',
  'previousSchool', 'bloodType', 'temporaryPassword', 'reason', 'description', 'memo', 'narration', 'idToken', 'accessToken',
  'portalLink', 'gatewayReference', 'transactionReference', 'bankReference', 'chequeNumber', 'accountNumber',
]);
/** Strings kept in person records. Values are categorical, dates or codes; never free text. */
const PERSON_STRING_ALLOW = new Set([
  'status', 'gender', 'sex', 'sexDescriptor', 'gradeLevel', 'currentGradeLevel', 'entryGradeLevel', 'exitGradeLevel',
  'role', 'globalRole', 'schoolRole', 'roles', 'positionTitle', 'title', 'relationship', 'relationshipType', 'type', 'kind',
  'category', 'method', 'paymentMethod', 'currency', 'frequency', 'feeType', 'feeCategory', 'source', 'mode',
  'academicYearName', 'schoolName', 'sectionName', 'sectionNumber', 'sectionIdentifier', 'classroomName', 'courseCode',
  'courseTitle', 'courseName', 'subject', 'shift', 'invoiceNumber', 'receiptNumber', 'creditNoteNumber', 'refundNumber',
  'attendanceStatus', 'entryType', 'exitWithdrawType', 'enrollmentStatus', 'studentStatus', 'employmentStatus',
  'homeLanguage', 'primaryLanguage', 'motherTongueDescriptor', 'languageDescriptor', 'ethnicityDescriptor', 'religion',
  'scholarshipCategory', 'telephoneNumberType', 'telephoneNumberTypeDescriptor', 'electronicMailTypeDescriptor',
  'addressTypeDescriptor', 'district', 'province', 'country', 'state', 'nationality', 'countryOfBirth', 'period',
  'calendarSystem', 'derivedFrom', 'session', 'term', 'termName', 'examName', 'grade', 'letterGrade', 'result',
  'promotionStatus', 'transportRouteId', 'departmentName', 'priority', 'severity', 'level', 'tier', 'dayOfWeek',
  'dueDateBs', 'dateBs', 'monthBs', 'calendarMonth', 'billingPeriod', 'periodLabel', 'feeStructureName', 'lineType',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const DATE_KEY_RE = /(Date|At|On|From|To|Since|Until)$|^date$|^day$/;
const PHONE_KEY_RE = /phone|mobile|telephone|contactNumber|whatsapp/i;
const EMAIL_KEY_RE = /email|electronicMail/i;
/** Fake phones live in this block, which is not allocated to a Nepali carrier. */
export const FAKE_PHONE_PREFIX = '9700';
const REAL_PHONE_RE = /(?<!\d)(?:\+?977[- ]?)?9[678]\d{8}(?!\d)/;

export interface PseudonymizeReport {
  droppedKeys: Record<string, number>;
  pseudonymizedKeys: Record<string, number>;
  records: number;
}

export interface LeakHit {
  path: string;
  /** collision: a generated fake name happens to equal a real one; not a leak, reported for review. */
  rule: 'real-value' | 'phone-shape' | 'collision';
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

export class Pseudonymizer {
  private readonly key: Uint8Array;
  private readonly realValues = new Set<string>();
  private readonly fakeFullNames = new Set<string>();
  private readonly report: PseudonymizeReport = { droppedKeys: {}, pseudonymizedKeys: {}, records: 0 };

  constructor(key: string) {
    if (!key || key.length < 32) throw new Error('mapping key must be at least 32 characters');
    this.key = utf8(key);
  }

  private h(ns: string, value: string): Uint8Array {
    return hmacSha256(this.key, utf8(`${ns}\u0000${value}`));
  }

  private n(ns: string, value: string, mod: number): number {
    const b = this.h(ns, value);
    return (((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0) % mod;
  }

  private pick(list: string[], ns: string, value: string): string {
    const b = this.h(ns, value);
    return list[(((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0) % list.length];
  }

  uuid(value: string): string {
    const x = toHex(this.h('uuid', value.toLowerCase()));
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}-${'89ab'[parseInt(x[16], 16) & 3]}${x.slice(17, 20)}-${x.slice(20, 32)}`;
  }

  private nameToken(token: string, family: boolean): string {
    if (TITLES.has(token.replace(/\.$/, '').toLowerCase())) return token;
    return this.pick(family ? FAMILY : GIVEN, family ? 'family' : 'given', token.toLowerCase());
  }

  fullName(value: string): string {
    const tokens = value.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return value;
    this.remember(value);
    const fake = tokens.map((t, i) => this.nameToken(t, tokens.length > 1 && i === tokens.length - 1)).join(' ');
    this.fakeFullNames.add(norm(fake));
    return fake;
  }

  phone(value: string): string {
    const digits = value.replace(/\D/g, '');
    if (digits.length < 6) return value;
    this.remember(digits.slice(-10));
    return FAKE_PHONE_PREFIX + toHex(this.h('phone', digits.slice(-10))).replace(/[a-f]/g, '').padEnd(6, '0').slice(0, 6);
  }

  email(value: string): string {
    if (!value.includes('@')) return value;
    this.remember(value);
    return `mirror.${toHex(this.h('email', norm(value))).slice(0, 10)}@example.com`;
  }

  formatId(value: string): string {
    this.remember(value);
    const hex = toHex(this.h('id', value));
    let i = 0;
    return value.replace(/[A-Za-z0-9]/g, (c) => {
      const nib = parseInt(hex[i++ % hex.length], 16);
      if (/\d/.test(c)) return String(nib % 10);
      const ch = String.fromCharCode(65 + (nib % 26));
      return c === c.toLowerCase() ? ch.toLowerCase() : ch;
    });
  }

  birthDate(value: string): string {
    const m = /^(\d{4})-(\d{2})-\d{2}/.exec(value);
    if (!m) return '';
    this.remember(value.slice(0, 10));
    const day = String(1 + this.n('dob', value, 28)).padStart(2, '0');
    return `${m[1]}-${m[2]}-${day}${value.slice(10)}`;
  }

  address(key: string, value: string): string {
    this.remember(value);
    if (key === 'wardNumber') return String(1 + this.n('ward', value, 12));
    if (key === 'postalCode') return '44600';
    return `Mirror Tole ${1 + this.n('addr', value, 40)}`;
  }

  private remember(raw: string) {
    const v = norm(raw);
    if (v.length >= 4) this.realValues.add(v);
  }

  private count(bucket: Record<string, number>, key: string) {
    bucket[key] = (bucket[key] ?? 0) + 1;
  }

  /** Pseudonymizes one API record (or a list of them). Never mutates the input. */
  transform(kind: RecordKind, value: unknown): unknown {
    this.report.records++;
    return this.walk(kind, value, undefined);
  }

  private walk(kind: RecordKind, value: unknown, key: string | undefined): unknown {
    if (Array.isArray(value)) return value.map((v) => this.walk(kind, v, key));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const r = this.field(kind, k, v);
        if (r !== DROP) out[k] = r;
      }
      return out;
    }
    if (typeof value === 'string' && key !== undefined) return this.str(kind, key, value);
    return value;
  }

  private field(kind: RecordKind, key: string, value: unknown): unknown {
    if (DROP_KEYS.has(key)) {
      this.count(this.report.droppedKeys, key);
      return DROP;
    }
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const r = this.str(kind, key, value);
      if (r === DROP) this.count(this.report.droppedKeys, key);
      return r;
    }
    return this.walk(kind, value, key);
  }

  private str(kind: RecordKind, key: string, value: string): unknown {
    if (value === '') return value;
    const p = (fake: string) => {
      this.count(this.report.pseudonymizedKeys, key);
      return fake;
    };
    if (UUID_RE.test(value)) return this.uuid(value);
    if (NAME_FULL_KEYS.has(key) || (kind === 'person' && key === 'name')) return p(this.fullName(value));
    if (NAME_GIVEN_KEYS.has(key)) {
      this.remember(value);
      return p(value.split(/\s+/).map((t) => this.nameToken(t, false)).join(' '));
    }
    if (NAME_FAMILY_KEYS.has(key)) {
      this.remember(value);
      return p(value.split(/\s+/).map((t) => this.nameToken(t, true)).join(' '));
    }
    if (PHONE_KEY_RE.test(key)) return p(this.phone(value));
    if (EMAIL_KEY_RE.test(key)) return p(this.email(value));
    if (ID_KEYS.has(key)) return p(this.formatId(value));
    if (BIRTH_KEYS.has(key)) return p(this.birthDate(value));
    if (ADDRESS_KEYS.has(key)) return p(this.address(key, value));
    if (kind === 'structure') return value;
    if (PERSON_STRING_ALLOW.has(key)) return value;
    if (DATE_KEY_RE.test(key) && DATE_RE.test(value)) return value;
    return DROP;
  }

  getReport(): PseudonymizeReport {
    return { ...this.report, droppedKeys: { ...this.report.droppedKeys }, pseudonymizedKeys: { ...this.report.pseudonymizedKeys } };
  }

  /**
   * Scans transformed output for any real personal value seen during transform
   * (exact match, case-insensitive), and for phone-shaped values outside the fake
   * block. Reports paths only, never values.
   */
  leakCheck(output: unknown): LeakHit[] {
    const hits: LeakHit[] = [];
    const visit = (v: unknown, path: string): void => {
      if (Array.isArray(v)) return v.forEach((x, i) => visit(x, `${path}[${i}]`));
      if (v && typeof v === 'object') return Object.entries(v).forEach(([k, x]) => visit(x, path ? `${path}.${k}` : k));
      if (typeof v !== 'string') return;
      const n = norm(v);
      if (this.realValues.has(n)) hits.push({ path, rule: this.fakeFullNames.has(n) ? 'collision' : 'real-value' });
      const phone = REAL_PHONE_RE.exec(v);
      if (phone && !phone[0].replace(/\D/g, '').slice(-10).startsWith(FAKE_PHONE_PREFIX)) hits.push({ path, rule: 'phone-shape' });
    };
    visit(output, '');
    return hits;
  }
}

const DROP = Symbol('drop');
