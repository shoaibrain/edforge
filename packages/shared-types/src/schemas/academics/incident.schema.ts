/**
 * #2419 — incidents: report, list, open, edit, note, close and tell the
 * family, behind `acadIncidents` (off answers 404 INCIDENTS_DISABLED).
 * `discipline` maps to Ed-Fi DisciplineIncident + StudentDisciplineIncidentBehaviorAssociation,
 * `care` to ext:CareIncident; what a family was told is ext:IncidentAcknowledgement.
 * The academics service keeps its own copy (incidents/incident.dto.ts) until
 * this package is published; keep the two in step.
 */
import { z } from 'zod';

const uuid = z.string().uuid();
const isoDateTime = z.string().datetime({ offset: true });
const text = (max: number) => z.string().trim().min(1).max(max);

export const INCIDENT_KINDS = ['discipline', 'care'] as const;
export const incidentKindSchema = z.enum(INCIDENT_KINDS);
export type IncidentKind = z.infer<typeof incidentKindSchema>;

export const INCIDENT_STATUSES = ['open', 'closed'] as const;
export const incidentStatusSchema = z.enum(INCIDENT_STATUSES);
export type IncidentStatus = z.infer<typeof incidentStatusSchema>;

export const INCIDENT_MAX_STUDENTS = 20;
export const INCIDENT_MAX_NOTES = 100;

const incidentStudentsSchema = z.array(z.object({ studentId: uuid }).strict()).min(1).max(INCIDENT_MAX_STUDENTS)
  .refine((s) => new Set(s.map((x) => x.studentId)).size === s.length, { message: 'students must not repeat' });

export const createIncidentSchema = z.object({
  schoolId: uuid,
  kind: incidentKindSchema,
  occurredAt: isoDateTime,
  location: text(200).optional(),
  summary: text(4000),
  whatWasDone: text(2000).optional(),
  howTheyAreNow: text(2000).optional(),
  students: incidentStudentsSchema,
  /** A retry with the same key, by the same caller at the same school, answers the first incident. */
  idempotencyKey: z.string().min(8).max(100).optional(),
}).strict();
export type CreateIncidentDto = z.infer<typeof createIncidentSchema>;

export const INCIDENT_EDITABLE_FIELDS = ['occurredAt', 'location', 'summary', 'whatWasDone', 'howTheyAreNow', 'students'] as const;

/** The reporter, while the incident is open. */
export const updateIncidentSchema = z.object({
  schoolId: uuid,
  occurredAt: isoDateTime.optional(),
  /** `null` clears the line; so for `whatWasDone` and `howTheyAreNow`. */
  location: text(200).nullable().optional(),
  summary: text(4000).optional(),
  whatWasDone: text(2000).nullable().optional(),
  howTheyAreNow: text(2000).nullable().optional(),
  students: incidentStudentsSchema.optional(),
}).strict().refine((v) => INCIDENT_EDITABLE_FIELDS.some((f) => v[f] !== undefined), {
  message: 'Change at least one field',
});
export type UpdateIncidentDto = z.infer<typeof updateIncidentSchema>;

/** "What we did"; once the incident is closed, a correction and `reason` is required. */
export const incidentNoteSchema = z.object({
  schoolId: uuid,
  text: text(2000),
  reason: text(500).optional(),
}).strict();
export type IncidentNoteDto = z.infer<typeof incidentNoteSchema>;

export const closeIncidentSchema = z.object({ schoolId: uuid, actionTaken: text(2000) }).strict();
export type CloseIncidentDto = z.infer<typeof closeIncidentSchema>;

/** One child per call; the message is kept as sent. */
export const tellFamilySchema = z.object({ schoolId: uuid, studentId: uuid, message: text(1000) }).strict();
export type TellFamilyDto = z.infer<typeof tellFamilySchema>;

export const incidentListQuerySchema = z.object({
  schoolId: uuid,
  studentId: uuid.optional(),
  sectionId: z.string().trim().min(1).max(100).optional(),
  status: incidentStatusSchema.optional(),
  cursor: z.string().max(400).optional(),
}).strict();
export type IncidentListQueryDto = z.infer<typeof incidentListQuerySchema>;

export const familyIncidentQuerySchema = z.object({ studentId: uuid }).strict();
export const acknowledgeIncidentSchema = z.object({ studentId: uuid }).strict();
export type AcknowledgeIncidentDto = z.infer<typeof acknowledgeIncidentSchema>;

/** A guardian as the school names them: never a phone number or an address. */
export const incidentGuardianSchema = z.object({ name: z.string(), relation: z.string().nullable() });
export type IncidentGuardian = z.infer<typeof incidentGuardianSchema>;

export const incidentFamilyNoticeSchema = z.object({
  studentId: uuid,
  toldAt: z.string(),
  toldBy: z.object({ name: z.string() }),
  acknowledgedAt: z.string().nullable(),
  /** The guardian who said "I've read it". */
  acknowledgedBy: incidentGuardianSchema.nullable(),
});
export type IncidentFamilyNotice = z.infer<typeof incidentFamilyNoticeSchema>;

export const incidentListItemSchema = z.object({
  incidentId: uuid,
  schoolId: uuid,
  kind: incidentKindSchema,
  status: incidentStatusSchema,
  occurredAt: z.string(),
  location: z.string().nullable(),
  summary: z.string(),
  whatWasDone: z.string().nullable(),
  howTheyAreNow: z.string().nullable(),
  studentCount: z.number().int(),
  students: z.array(z.object({ studentId: uuid, name: z.string() })),
  reportedBy: z.object({ staffId: z.string().nullable(), name: z.string() }),
  reportedAt: z.string(),
  closedAt: z.string().nullable(),
  familyToldCount: z.number().int(),
  familyNotices: z.array(incidentFamilyNoticeSchema),
});
export type IncidentListItem = z.infer<typeof incidentListItemSchema>;

export const incidentSchema = incidentListItemSchema.extend({
  actionTaken: z.string().nullable(),
  closedBy: z.object({ name: z.string() }).nullable(),
  notes: z.array(z.object({
    noteId: uuid,
    text: z.string(),
    reason: z.string().nullable(),
    by: z.object({ name: z.string() }),
    at: z.string(),
    afterClose: z.boolean(),
  })),
  canEdit: z.boolean(),
  canClose: z.boolean(),
  canTellFamily: z.boolean(),
  /** Who a tell-family would reach, per student; `[]` unless `canTellFamily`. An empty `recipients` means nobody can be told. */
  familyRecipients: z.array(z.object({ studentId: uuid, recipients: z.array(incidentGuardianSchema) })),
});
export type Incident = z.infer<typeof incidentSchema>;

export const incidentListResponseSchema = z.object({ items: z.array(incidentListItemSchema), nextCursor: z.string().nullable() });
export type IncidentListResponse = z.infer<typeof incidentListResponseSchema>;

/** What a family sees: the message as sent, never later edits, and no other child. */
export const familyIncidentSchema = z.object({
  incidentId: uuid,
  studentId: uuid,
  kind: incidentKindSchema,
  occurredAt: z.string(),
  message: z.string(),
  toldAt: z.string(),
  acknowledgedAt: z.string().nullable(),
});
export type FamilyIncident = z.infer<typeof familyIncidentSchema>;

export const familyIncidentListResponseSchema = z.object({ items: z.array(familyIncidentSchema) });
export type FamilyIncidentListResponse = z.infer<typeof familyIncidentListResponseSchema>;
