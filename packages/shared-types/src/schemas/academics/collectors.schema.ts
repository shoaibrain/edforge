/**
 * #2431 — the adults who may collect a student (from the bus, the gate or a
 * residence pass), dated additions by a guardian, and the adults the school
 * must never hand the student to. Names, relationships and photos only: no
 * phone numbers or emails are ever part of these reads.
 *
 * Never-hand-to is for the school administration and the people who hand the
 * child over (bus crew, gate). A guardian never receives it, not even as an
 * empty list: the named adult can be the child's own parent. A collector who
 * matches a never-hand-to entry is withheld from the crew and the gate, and a
 * guardian sees only that the office must check it.
 */
import { z } from 'zod';
import { dateSchema } from '../common';

/** `standing`: until removed; `dated`: counts only on the dates in `validOn`. */
export const COLLECTOR_KINDS = ['standing', 'dated'] as const;
export const collectorKindSchema = z.enum(COLLECTOR_KINDS);
export type CollectorKind = z.infer<typeof collectorKindSchema>;

/** `needsOfficeCheck`: the school office must confirm this person before anyone hands the child over. No reason is given. */
export const COLLECTOR_STATUSES = ['active', 'awaitingAcceptance', 'needsOfficeCheck'] as const;
export const collectorStatusSchema = z.enum(COLLECTOR_STATUSES);
export type CollectorStatus = z.infer<typeof collectorStatusSchema>;

export const collectorsSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type CollectorsSchoolQueryDto = z.infer<typeof collectorsSchoolQuerySchema>;

export const collectorPhotoQuerySchema = z.object({
  schoolId: z.string().uuid(),
  size: z.literal('96').optional(),
  /** The `photoVersion` the caller holds; the image is cached for good only at that version. */
  v: z.string().max(64).optional(),
});
export type CollectorPhotoQueryDto = z.infer<typeof collectorPhotoQuerySchema>;

const personName = z.string().trim().min(1).max(120);

/** Most dates one dated entry may name, and how far ahead the last may be. */
export const COLLECTOR_MAX_DATES = 7;
export const COLLECTOR_DAYS_AHEAD = 14;

export const createCollectorSchema = z.object({
  name: personName,
  relationship: z.string().trim().min(1).max(60),
  /** A guardian may add only `dated`; the school administration adds both. */
  kind: collectorKindSchema,
  /** `dated`: the school days it counts for (1 to 7 dates, today up to 14 days ahead, the school's own dates). Ignored for `standing`. */
  validOn: z.array(dateSchema).min(1).max(COLLECTOR_MAX_DATES).optional(),
  /** A parent of another family, picked from `friend-candidates`: the entry waits until a guardian of that family accepts. */
  friendCandidateToken: z.string().min(16).max(128).optional(),
  /** The same, by student id: the school administration only. */
  otherFamilyStudentId: z.string().uuid().optional(),
  /** From `POST .../collectors/photo-uploads`, once the file is uploaded and checked (409 COLLECTOR_PHOTO_SCANNING until then: send the same request again). */
  photoUploadId: z.string().uuid().optional(),
  /** Sent again with the same key when the signal returns: the first answer comes back and nothing is added twice. */
  idempotencyKey: z.string().trim().min(8).max(100),
}).strict().refine((v) => !(v.friendCandidateToken && v.otherFamilyStudentId), { message: 'Name the other family once', path: ['friendCandidateToken'] });
export type CreateCollectorDto = z.infer<typeof createCollectorSchema>;

export const createCollectorPhotoUploadSchema = z.object({
  fileType: z.enum(['image/jpeg', 'image/png']),
  fileSize: z.number().int().positive().max(5 * 1024 * 1024),
}).strict();
export type CreateCollectorPhotoUploadDto = z.infer<typeof createCollectorPhotoUploadSchema>;

/** PUT the file to `uploadUrl` with the same content type and length, then pass `photoUploadId` on the collector. The upload lasts one day. */
export const collectorPhotoUploadResponseSchema = z.object({
  photoUploadId: z.string().uuid(),
  uploadUrl: z.string().url(),
  uploadExpiresIn: z.number().int(),
});
export type CollectorPhotoUploadResponseDto = z.infer<typeof collectorPhotoUploadResponseSchema>;

export const createNeverHandToSchema = z.object({
  name: personName,
  /** A guardian or contact on the student's record, when the person is one: their entries are then withheld whatever name they are given. */
  contactId: z.string().min(1).max(64).optional(),
  note: z.string().trim().min(1).max(300).optional(),
}).strict();
export type CreateNeverHandToDto = z.infer<typeof createNeverHandToSchema>;

export const collectorSchema = z.object({
  /** An entry id, or the guardian id for a guardian taken from the student's record. */
  collectorId: z.string().min(1),
  name: z.string(),
  relationship: z.string(),
  /** Present when the collector has a photo: read it at `.../collectors/{collectorId}/photo?size=96&v=`. */
  photoVersion: z.string().optional(),
  kind: collectorKindSchema,
  /** `guardian`: a guardian on the student's record marked as able to collect (edit the record to change it); `added`: an entry on this list. */
  source: z.enum(['guardian', 'added']),
  /** `dated`: the dates it counts for. It stops counting after the last without a delete. */
  validOn: z.array(dateSchema).optional(),
  status: collectorStatusSchema,
  acceptedAt: z.string().datetime().optional(),
  /** `relation`: the adder's relationship to the student (for example "Mother"), or the staff role. */
  addedBy: z.object({ name: z.string(), relation: z.string() }),
  addedAt: z.string().datetime(),
});
export type CollectorDto = z.infer<typeof collectorSchema>;

/** An entry: in full for the school administration; a warden gets `entryId` and `name` only. */
export const neverHandToSchema = z.object({
  entryId: z.string().uuid(),
  name: z.string(),
  contactId: z.string().optional(),
  photoVersion: z.string().optional(),
  note: z.string().optional(),
});
export type NeverHandToDto = z.infer<typeof neverHandToSchema>;

/** What the people who hand a child over see of an entry: the name and face, never the note. */
export const neverHandToHandoverSchema = z.object({
  name: z.string(),
  photoVersion: z.string().optional(),
});
export type NeverHandToHandoverDto = z.infer<typeof neverHandToHandoverSchema>;

/**
 * Today's and future dated entries and the standing list; past dated entries
 * are left out. `neverHandTo` is present for the school administration and
 * for a warden, never for a guardian; a warden's `items` leave out withheld collectors.
 */
export const studentCollectorsResponseSchema = z.object({
  studentId: z.string().uuid(),
  items: z.array(collectorSchema),
  neverHandTo: z.array(neverHandToSchema).optional(),
});
export type StudentCollectorsResponseDto = z.infer<typeof studentCollectorsResponseSchema>;

/**
 * The answer to an add. `alreadyChosen` holds the dated entries another adult
 * already made for any of the same dates, so the second parent sees the first one's choice.
 */
export const createCollectorResponseSchema = z.object({
  collector: collectorSchema,
  alreadyChosen: z.array(collectorSchema),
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

/**
 * Students in the child's own classrooms whose family a guardian may name as
 * collector. Never student ids: a token stands for the student for one day,
 * and only for this child's family.
 */
export const friendCandidatesResponseSchema = z.object({
  items: z.array(z.object({
    candidateToken: z.string(),
    firstName: z.string(),
    lastInitial: z.string(),
  })),
});
export type FriendCandidatesResponseDto = z.infer<typeof friendCandidatesResponseSchema>;

export const gateCollectorsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  date: dateSchema.optional(),
});
export type GateCollectorsQueryDto = z.infer<typeof gateCollectorsQuerySchema>;

/** Every bus rider's collectors for one afternoon, for the gate (the school administration). Withheld collectors are left out. */
export const gateCollectorsResponseSchema = z.object({
  date: dateSchema,
  items: z.array(z.object({
    studentId: z.string().uuid(),
    routeId: z.string().uuid(),
    collectors: z.array(collectorSchema),
    neverHandTo: z.array(neverHandToHandoverSchema),
  })),
});
export type GateCollectorsResponseDto = z.infer<typeof gateCollectorsResponseSchema>;
