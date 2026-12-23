import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/**
 * #2419 — incident bodies and answers. Mirrors
 * packages/shared-types/src/schemas/academics/incident.schema.ts, which is not
 * published yet; keep the two in step.
 */
const uuid = z.string().uuid();
const isoDateTime = z.string().datetime({ offset: true });
const text = (max: number) => z.string().trim().min(1).max(max);

export const INCIDENT_KINDS = ['discipline', 'care'] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];
export const INCIDENT_STATUSES = ['open', 'closed'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const INCIDENT_MAX_STUDENTS = 20;
export const INCIDENT_MAX_NOTES = 100;

const studentIds = z.array(uuid).min(1).max(INCIDENT_MAX_STUDENTS)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'studentIds must not repeat' });

export const createIncidentSchema = z.object({
  schoolId: uuid,
  kind: z.enum(INCIDENT_KINDS),
  occurredAt: isoDateTime,
  location: text(200).optional(),
  summary: text(4000),
  studentIds,
}).strict();

export const updateIncidentSchema = z.object({
  schoolId: uuid,
  occurredAt: isoDateTime.optional(),
  location: text(200).optional(),
  summary: text(4000).optional(),
  studentIds: studentIds.optional(),
}).strict().refine((v) => v.occurredAt !== undefined || v.location !== undefined || v.summary !== undefined || v.studentIds !== undefined, {
  message: 'Change at least one field',
});

export const incidentNoteSchema = z.object({
  schoolId: uuid,
  text: text(2000),
  reason: text(500).optional(),
}).strict();

export const closeIncidentSchema = z.object({
  schoolId: uuid,
  actionTaken: text(2000),
}).strict();

export const tellFamilySchema = z.object({
  schoolId: uuid,
  studentId: uuid,
  message: text(1000),
}).strict();

export const incidentListQuerySchema = z.object({
  schoolId: uuid,
  studentId: uuid.optional(),
  sectionId: z.string().trim().min(1).max(100).optional(),
  status: z.enum(INCIDENT_STATUSES).optional(),
  cursor: z.string().max(400).optional(),
}).strict();

export const incidentSchoolQuerySchema = z.object({ schoolId: uuid }).strict();
export const familyIncidentQuerySchema = z.object({ studentId: uuid }).strict();
export const acknowledgeIncidentSchema = z.object({ studentId: uuid }).strict();

export type CreateIncidentInput = z.infer<typeof createIncidentSchema>;
export type UpdateIncidentInput = z.infer<typeof updateIncidentSchema>;
export type IncidentNoteInput = z.infer<typeof incidentNoteSchema>;
export type CloseIncidentInput = z.infer<typeof closeIncidentSchema>;
export type TellFamilyInput = z.infer<typeof tellFamilySchema>;
export type IncidentListQuery = z.infer<typeof incidentListQuerySchema>;

export class CreateIncidentDto extends createZodDto(createIncidentSchema) {}
export class UpdateIncidentDto extends createZodDto(updateIncidentSchema) {}
export class IncidentNoteDto extends createZodDto(incidentNoteSchema) {}
export class CloseIncidentDto extends createZodDto(closeIncidentSchema) {}
export class TellFamilyDto extends createZodDto(tellFamilySchema) {}
export class IncidentListQueryDto extends createZodDto(incidentListQuerySchema) {}
export class IncidentSchoolQueryDto extends createZodDto(incidentSchoolQuerySchema) {}
export class FamilyIncidentQueryDto extends createZodDto(familyIncidentQuerySchema) {}
export class AcknowledgeIncidentDto extends createZodDto(acknowledgeIncidentSchema) {}

export interface IncidentListItem {
  incidentId: string;
  schoolId: string;
  kind: IncidentKind;
  status: IncidentStatus;
  occurredAt: string;
  studentCount: number;
  students: { studentId: string; name: string }[];
  reportedBy: { staffId: string | null; name: string };
  reportedAt: string;
  closedAt: string | null;
  familyToldCount: number;
}

export interface Incident extends IncidentListItem {
  location: string | null;
  summary: string;
  actionTaken: string | null;
  closedBy: { name: string } | null;
  notes: { noteId: string; text: string; reason: string | null; by: { name: string }; at: string; afterClose: boolean }[];
  familyNotices: { studentId: string; toldAt: string; toldBy: { name: string }; acknowledgedAt: string | null }[];
  canEdit: boolean;
  canClose: boolean;
  canTellFamily: boolean;
}

/** What a family sees: the message as sent, never later edits, and no other child. */
export interface FamilyIncident {
  incidentId: string;
  studentId: string;
  kind: IncidentKind;
  occurredAt: string;
  message: string;
  toldAt: string;
  acknowledgedAt: string | null;
}

export interface IncidentListResponse { items: IncidentListItem[]; nextCursor: string | null }
export interface FamilyIncidentListResponse { items: FamilyIncident[] }
