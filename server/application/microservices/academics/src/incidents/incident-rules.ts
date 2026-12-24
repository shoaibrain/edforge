/**
 * #2419 — incidents: rows, keys and the rights table, with no framework imports.
 *
 * Ed-Fi: a `discipline` incident is a DisciplineIncident with one
 * StudentDisciplineIncidentBehaviorAssociation per student; a `care` incident
 * (a bump, a fever) is ext:CareIncident with its student rows. What a family
 * was told, and their "I've read it", is ext:IncidentAcknowledgement.
 *
 * Rows in the tenant's partition of the academics table:
 * - `INCIDENT#{schoolId}#{incidentId}`: the incident, on the school's GSI1
 *   partition (`INCIDENT#{occurredAt}#{incidentId}`), newest first;
 * - `INCIDENT_STUDENT#{schoolId}#{studentId}#{incidentId}`: one per student,
 *   for a student's or a classroom's list;
 * - `INCIDENT_NOTICE#{schoolId}#{studentId}#{incidentId}`: the message one
 *   family was sent, as sent (a snapshot), and when they read it.
 * No new index.
 */
import { createHash } from 'crypto';
import type { IncidentGuardian, IncidentKind, IncidentStatus } from './incident.dto';

export const IncidentKeys = {
  incident: (schoolId: string, incidentId: string) => `INCIDENT#${schoolId}#${incidentId}`,
  student: (schoolId: string, studentId: string, incidentId: string) => `INCIDENT_STUDENT#${schoolId}#${studentId}#${incidentId}`,
  studentPrefix: (schoolId: string, studentId: string) => `INCIDENT_STUDENT#${schoolId}#${studentId}#`,
  notice: (schoolId: string, studentId: string, incidentId: string) => `INCIDENT_NOTICE#${schoolId}#${studentId}#${incidentId}`,
  noticePrefix: (schoolId: string, studentId: string) => `INCIDENT_NOTICE#${schoolId}#${studentId}#`,
  sort: (occurredAt: string, incidentId: string) => `INCIDENT#${occurredAt}#${incidentId}`,
};

export const incidentEntityType = (kind: IncidentKind) => (kind === 'discipline' ? 'DISCIPLINE_INCIDENT' : 'CARE_INCIDENT');
export const incidentStudentEntityType = (kind: IncidentKind) =>
  (kind === 'discipline' ? 'STUDENT_DISCIPLINE_INCIDENT_BEHAVIOR_ASSOCIATION' : 'STUDENT_CARE_INCIDENT_ASSOCIATION');

/** Who did something, named as they were at the time. */
export interface IncidentActor { userId: string; staffId: string | null; name: string }

export interface IncidentNoteRow {
  noteId: string;
  text: string;
  reason?: string;
  by: IncidentActor;
  at: string;
  afterClose: boolean;
}

export interface IncidentFamilyNoticeSummary { toldAt: string; toldBy: IncidentActor; acknowledgedAt?: string; acknowledgedBy?: IncidentGuardian }

export interface IncidentRow {
  tenantId: string;
  entityKey: string;
  entityType: 'DISCIPLINE_INCIDENT' | 'CARE_INCIDENT';
  gsi1pk: string;
  gsi1sk: string;
  incidentId: string;
  schoolId: string;
  kind: IncidentKind;
  status: IncidentStatus;
  occurredAt: string;
  location?: string | null;
  summary: string;
  whatWasDone?: string | null;
  howTheyAreNow?: string | null;
  studentIds: string[];
  reportedBy: IncidentActor;
  reportedAt: string;
  actionTaken?: string;
  closedBy?: IncidentActor;
  closedAt?: string;
  notes: IncidentNoteRow[];
  familyNotices: Record<string, IncidentFamilyNoticeSummary>;
  isActive: boolean;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
}

export interface IncidentStudentRow {
  tenantId: string;
  entityKey: string;
  entityType: ReturnType<typeof incidentStudentEntityType>;
  incidentId: string;
  schoolId: string;
  studentId: string;
  kind: IncidentKind;
  createdAt: string;
}

export interface IncidentNoticeRow {
  tenantId: string;
  entityKey: string;
  entityType: 'INCIDENT_ACKNOWLEDGEMENT';
  incidentId: string;
  schoolId: string;
  studentId: string;
  kind: IncidentKind;
  occurredAt: string;
  message: string;
  toldAt: string;
  toldBy: IncidentActor;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
}

/** Read every incident at the school; close; tell the family. */
export const INCIDENT_LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Counselor']);
/** Report, and read and edit only their own reports. */
export const INCIDENT_REPORTER_ROLES = new Set(['Teacher', 'Staff', 'Nurse']);
/** Once every student on an incident has left the school, only these still read it. */
export const INCIDENT_AFTER_LEAVING_ROLES = new Set(['TenantAdmin', 'Principal']);

/** The caller as the rights table sees them at one school. */
export interface IncidentCaller {
  userId: string;
  role: string;
  leader: boolean;
  reporter: boolean;
  /** Students staying now in a residence the caller keeps as a warden. */
  residents: Set<string>;
}

export interface StudentFacts { studentId: string; firstName?: string; lastName?: string; preferredName?: string; primarySchoolId?: string; status?: string }

const LEFT_STATUSES = new Set(['inactive', 'graduated', 'transferred', 'withdrawn']);

export function hasLeft(student: StudentFacts | undefined, schoolId: string): boolean {
  return !student || student.primarySchoolId !== schoolId || LEFT_STATUSES.has(student.status ?? '');
}

/** Every student on the incident has left: the record is kept, read-only, for the Principal. */
export function readOnly(row: IncidentRow, students: Map<string, StudentFacts>): boolean {
  return row.studentIds.every((id) => hasLeft(students.get(id), row.schoolId));
}

export function canRead(row: IncidentRow, caller: IncidentCaller, students: Map<string, StudentFacts>): boolean {
  if (readOnly(row, students)) return INCIDENT_AFTER_LEAVING_ROLES.has(caller.role);
  return caller.leader || row.reportedBy.userId === caller.userId || row.studentIds.some((id) => caller.residents.has(id));
}

export const canEdit = (row: IncidentRow, caller: IncidentCaller, students: Map<string, StudentFacts>) =>
  row.status === 'open' && row.reportedBy.userId === caller.userId && !readOnly(row, students);
export const canClose = (row: IncidentRow, caller: IncidentCaller, students: Map<string, StudentFacts>) =>
  row.status === 'open' && caller.leader && !readOnly(row, students);
export const canTellFamily = (row: IncidentRow, caller: IncidentCaller, students: Map<string, StudentFacts>) =>
  caller.leader && !readOnly(row, students);

export function studentName(s: StudentFacts | undefined): string {
  if (!s) return 'Former student';
  return [s.preferredName || s.firstName, s.lastName].filter(Boolean).join(' ') || 'Student';
}

export function firstName(s: StudentFacts | undefined): string {
  return s?.preferredName || s?.firstName || 'your child';
}

/**
 * The incident id a create with `idempotencyKey` gets: the same caller, school
 * and key always name the same row, so a retry finds the first incident by
 * key instead of a scan. Shaped as a name-based (v5-style) UUID.
 */
export function idempotentIncidentId(tenantId: string, schoolId: string, userId: string, key: string): string {
  const h = createHash('sha256').update(['incident', tenantId, schoolId, userId, key].join('\u0000')).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const position = (row: Pick<IncidentRow, 'occurredAt' | 'incidentId'>) => IncidentKeys.sort(row.occurredAt, row.incidentId);

export function encodeCursor(row: Pick<IncidentRow, 'occurredAt' | 'incidentId'>): string {
  return Buffer.from(JSON.stringify({ o: row.occurredAt, i: row.incidentId })).toString('base64url');
}

/** The list position a cursor names, or null when it is not one of ours. */
export function decodeCursor(cursor: string): { occurredAt: string; incidentId: string } | null {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { o?: unknown; i?: unknown };
    if (typeof v.o !== 'string' || typeof v.i !== 'string' || Number.isNaN(Date.parse(v.o)) || !/^[0-9a-f-]{36}$/.test(v.i)) return null;
    return { occurredAt: v.o, incidentId: v.i };
  } catch {
    return null;
  }
}
