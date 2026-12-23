/**
 * #2431 — the adults who may collect a student (from the bus, the gate or a
 * residence pass), today-only additions by a guardian, and the adults the
 * school must never hand the student to. Names and relationships only: no
 * phone numbers or emails are ever part of these reads.
 */
import { z } from 'zod';
import { dateSchema } from '../common';

export const COLLECTOR_KINDS = ['standing', 'todayOnly'] as const;
export const collectorKindSchema = z.enum(COLLECTOR_KINDS);
export type CollectorKind = z.infer<typeof collectorKindSchema>;

export const COLLECTOR_STATUSES = ['active', 'awaitingAcceptance'] as const;
export const collectorStatusSchema = z.enum(COLLECTOR_STATUSES);
export type CollectorStatus = z.infer<typeof collectorStatusSchema>;

export const collectorsSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type CollectorsSchoolQueryDto = z.infer<typeof collectorsSchoolQuerySchema>;

const personName = z.string().trim().min(1).max(120);

export const createCollectorSchema = z.object({
  name: personName,
  relationship: z.string().trim().min(1).max(60),
  /** A guardian may add only `todayOnly`; the school administration adds both. */
  kind: collectorKindSchema,
  /** `todayOnly`: the school day it counts for, today by default. Ignored for `standing`. */
  validOn: dateSchema.optional(),
  /** A parent of another family, named by that family's child: the entry waits until a guardian of that child accepts. */
  otherFamilyStudentId: z.string().uuid().optional(),
}).strict();
export type CreateCollectorDto = z.infer<typeof createCollectorSchema>;

export const createNeverHandToSchema = z.object({
  name: personName,
  note: z.string().trim().min(1).max(300).optional(),
}).strict();
export type CreateNeverHandToDto = z.infer<typeof createNeverHandToSchema>;

export const collectorSchema = z.object({
  /** An entry id, or the guardian id for a guardian taken from the student's record. */
  collectorId: z.string().min(1),
  name: z.string(),
  relationship: z.string(),
  /** Reserved for a collector photo; absent until collector photos exist. */
  photoVersion: z.string().optional(),
  kind: collectorKindSchema,
  /** `guardian`: a guardian on the student's record marked as able to collect (edit the record to change it); `added`: an entry on this list. */
  source: z.enum(['guardian', 'added']),
  /** `todayOnly`: the day it counts for. It stops counting after that day without a delete. */
  validOn: dateSchema.optional(),
  status: collectorStatusSchema,
  /** Set on an entry that names a parent of another family. */
  otherFamilyStudentId: z.string().uuid().optional(),
  acceptedAt: z.string().datetime().optional(),
  addedBy: z.object({ name: z.string(), role: z.string() }),
  addedAt: z.string().datetime(),
});
export type CollectorDto = z.infer<typeof collectorSchema>;

export const neverHandToSchema = z.object({
  entryId: z.string().uuid(),
  name: z.string(),
  photoVersion: z.string().optional(),
  note: z.string().optional(),
});
export type NeverHandToDto = z.infer<typeof neverHandToSchema>;

/** Today's and future today-only entries and the standing list; past today-only entries are left out. */
export const studentCollectorsResponseSchema = z.object({
  studentId: z.string().uuid(),
  items: z.array(collectorSchema),
  neverHandTo: z.array(neverHandToSchema),
});
export type StudentCollectorsResponseDto = z.infer<typeof studentCollectorsResponseSchema>;

/**
 * The answer to an add. `earlierChoices` holds the today-only entries another
 * adult already made for the same day, so the second parent sees the first one's choice.
 */
export const createCollectorResponseSchema = z.object({
  collector: collectorSchema,
  earlierChoices: z.array(collectorSchema),
});
export type CreateCollectorResponseDto = z.infer<typeof createCollectorResponseSchema>;

/** Entries on other students that name this student's family and wait for its acceptance. */
export const collectorRequestsResponseSchema = z.object({
  items: z.array(z.object({
    studentId: z.string().uuid(),
    studentFirstName: z.string(),
    collector: collectorSchema,
  })),
});
export type CollectorRequestsResponseDto = z.infer<typeof collectorRequestsResponseSchema>;
