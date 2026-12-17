/**
 * #1976 — a guardian's consent for one student, kept per guardian and per
 * consent type. The school is the controller and EdForge the processor; the
 * school records what the guardian agreed to (or withdrew) and which notice
 * text they saw. Every change is an event that is never edited.
 */
import { z } from 'zod';
import { isoDateSchema } from '../common';

/**
 * `data_processing`: the school keeps the student's records in EdForge.
 * `cross_border_hosting`: those records are hosted outside Nepal.
 */
export const GUARDIAN_CONSENT_TYPES = ['data_processing', 'cross_border_hosting'] as const;
export const guardianConsentTypeSchema = z.enum(GUARDIAN_CONSENT_TYPES);
export type GuardianConsentType = z.infer<typeof guardianConsentTypeSchema>;

/** Notice versions a guardian may consent to. Add a new version here before any form or page shows its text. */
export const GUARDIAN_CONSENT_NOTICE_VERSIONS: Readonly<Record<GuardianConsentType, readonly string[]>> = {
  data_processing: ['2026-12-v1'],
  cross_border_hosting: ['2026-12-v1'],
};

export const GUARDIAN_CONSENT_STATUSES = ['granted', 'withdrawn'] as const;
export const guardianConsentStatusSchema = z.enum(GUARDIAN_CONSENT_STATUSES);
export type GuardianConsentStatus = z.infer<typeof guardianConsentStatusSchema>;

/** How the school received the guardian's answer. */
export const GUARDIAN_CONSENT_METHODS = ['paper_form', 'in_person', 'phone', 'email'] as const;
export const guardianConsentMethodSchema = z.enum(GUARDIAN_CONSENT_METHODS);
export type GuardianConsentMethod = z.infer<typeof guardianConsentMethodSchema>;

export const guardianConsentQuerySchema = z.object({
  schoolId: z.string().uuid(),
  guardianId: z.string().min(1).max(100).optional(),
});
export type GuardianConsentQueryDto = z.infer<typeof guardianConsentQuerySchema>;

export const recordGuardianConsentSchema = z.object({
  consentType: guardianConsentTypeSchema,
  status: guardianConsentStatusSchema,
  /** Required to grant; a withdrawal withdraws whatever version is in force. */
  noticeVersion: z.string().trim().min(1).max(40).optional(),
  method: guardianConsentMethodSchema,
}).refine((v) => v.status !== 'granted' || v.noticeVersion !== undefined, { message: 'A grant names the notice version', path: ['noticeVersion'] })
  .refine((v) => v.noticeVersion === undefined || GUARDIAN_CONSENT_NOTICE_VERSIONS[v.consentType].includes(v.noticeVersion), { message: 'Unknown notice version for this consent type', path: ['noticeVersion'] });
export type RecordGuardianConsentDto = z.infer<typeof recordGuardianConsentSchema>;

const consentFields = {
  studentId: z.string().uuid(),
  guardianId: z.string(),
  schoolId: z.string().uuid(),
  consentType: guardianConsentTypeSchema,
  status: guardianConsentStatusSchema,
  noticeVersion: z.string(),
  method: guardianConsentMethodSchema,
  /** Server time of the change. */
  recordedAt: isoDateSchema,
  /** User id of the staff member who recorded it. */
  recordedBy: z.string(),
};

export const guardianConsentResponseSchema = z.object(consentFields);
export type GuardianConsentResponseDto = z.infer<typeof guardianConsentResponseSchema>;

export const guardianConsentEventResponseSchema = z.object({
  ...consentFields,
  eventId: z.string().uuid(),
  /** The status before this event; absent on the first one. */
  previousStatus: guardianConsentStatusSchema.optional(),
});
export type GuardianConsentEventResponseDto = z.infer<typeof guardianConsentEventResponseSchema>;

export const guardianConsentListSchema = z.object({
  /** The status in force, one per guardian and type that has ever been recorded. */
  consents: z.array(guardianConsentResponseSchema),
  /** Every change, newest first. */
  history: z.array(guardianConsentEventResponseSchema),
});
export type GuardianConsentListDto = z.infer<typeof guardianConsentListSchema>;

export const recordGuardianConsentResponseSchema = z.object({
  consent: guardianConsentResponseSchema,
  /** False when the request matched what was already in force, so nothing was written. */
  changed: z.boolean(),
});
export type RecordGuardianConsentResponseDto = z.infer<typeof recordGuardianConsentResponseSchema>;
