/**
 * #2392 — cover a class for one day: who is free in a period, offer the period
 * to one or more free teachers, and the first to accept becomes that day's
 * substitute. The substitute holds a dated staff-section link for that date
 * only; the classroom's permanent staff is never changed.
 *
 * - `GET  /academics/cover-offers?schoolId=&view=free&sectionId=&classPeriodId=` who is free (leaders)
 * - `GET  /academics/cover-offers?schoolId=[&date=]` the day's offers (leaders: all; others: made to them)
 * - `POST /academics/cover-offers` offer a period (leaders); with `assign: true`, give it to one teacher at once
 * - `PATCH /academics/cover-offers/:offerId?schoolId=` `{ action: 'accept' }` (an offered teacher),
 *   `{ action: 'withdraw' }` (leaders, while open) or `{ action: 'release' }` (cancel an accepted cover until
 *   the period ends: the tenant admin, or the leader who offered it), `{ action: 'assign', staffId }` (leaders, while open), `{ action: 'remind' }` (leaders, while open:
 *   ask again, once in ten minutes)
 *
 * Behind `acadCoverOffers` (off by default). `release` tells the substitute. `assign`, `remind` and telling a
 * teacher they were asked also need `acadCoverAssign` (off by default).
 */
import { z } from 'zod';
import { dateSchema, timeSchema } from '../common';

/** Most teachers one offer can go to. */
export const COVER_OFFER_STAFF_MAX = 20;

/** A class period id goes into a sort key, so it may not hold the key separator. */
const classPeriodIdSchema = z.string().trim().min(1).max(100).regex(/^[^#]+$/, 'classPeriodId may not contain #');

export const coverOfferListQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Default: today in the tenant's timezone. */
  date: dateSchema.optional(),
  view: z.literal('free').optional(),
  /** `view=free`: the classroom and period to cover. */
  sectionId: z.string().uuid().optional(),
  classPeriodId: classPeriodIdSchema.optional(),
}).refine((q) => (q.view === 'free') === (q.sectionId !== undefined && q.classPeriodId !== undefined), {
  message: 'view=free needs sectionId and classPeriodId, and they apply to view=free only',
  path: ['view'],
});
export type CoverOfferListQueryDto = z.infer<typeof coverOfferListQuerySchema>;

export const coverOfferSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type CoverOfferSchoolQueryDto = z.infer<typeof coverOfferSchoolQuerySchema>;

export const createCoverOfferSchema = z.object({
  schoolId: z.string().uuid(),
  /** Must be today in the tenant's timezone when sent. */
  date: dateSchema.optional(),
  sectionId: z.string().uuid(),
  classPeriodId: classPeriodIdSchema,
  staffIds: z.array(z.string().uuid()).min(1).max(COVER_OFFER_STAFF_MAX),
  /** The one teacher in `staffIds`, who takes the period now without accepting. Also over an open offer for it. */
  assign: z.string().uuid().optional(),
}).strict().refine((b) => !b.assign || (b.staffIds.length === 1 && b.staffIds[0] === b.assign), { message: 'assign names the one teacher in staffIds', path: ['assign'] });
export type CreateCoverOfferDto = z.infer<typeof createCoverOfferSchema>;

export const coverOfferActionSchema = z.object({
  action: z.enum(['accept', 'withdraw', 'release', 'remind', 'assign']),
  /** `release` and `assign`: the offer's version as last read; a different one is 409 COVER_OFFER_CHANGED. */
  version: z.number().int().min(1).optional(),
  /** `assign`: the teacher who takes the period, asked or not. */
  staffId: z.string().uuid().optional(),
}).strict().refine((b) => (b.action === 'assign') === (b.staffId !== undefined), { message: 'staffId goes with assign', path: ['staffId'] });
export type CoverOfferActionDto = z.infer<typeof coverOfferActionSchema>;

/** Where "signed in" came from: the day's staff attendance, or why it could not be used. */
export const coverSignInSourceSchema = z.enum([
  /** The day's staff attendance was read: only staff marked present, late or half day are free. */
  'read',
  /** The school does not keep staff attendance: sign-in is not checked. */
  'not_kept',
  /** Staff attendance is kept but the day is not marked yet: sign-in is not checked. */
  'not_marked',
  /** The read failed: sign-in is not checked. */
  'unavailable',
]);
export type CoverSignInSource = z.infer<typeof coverSignInSourceSchema>;

export const coverFreeStaffSchema = z.object({
  staffId: z.string(),
  name: z.string().nullable(),
  /** The day's staff attendance; null when sign-in was not checked. */
  attendance: z.enum(['present', 'late', 'half_day']).nullable(),
  /** Periods the person teaches or covers that day, before this one is added. */
  periodsToday: z.number().int().min(0),
  /** With `acadCoverAssign`: the end of the person's free run that day. */
  freeUntil: timeSchema.nullable().optional(),
});
export type CoverFreeStaffDto = z.infer<typeof coverFreeStaffSchema>;

export const coverPeriodSchema = z.object({
  sectionId: z.string(),
  sectionName: z.string(),
  classPeriodId: z.string(),
  periodName: z.string().nullable(),
  startTime: timeSchema.nullable(),
  endTime: timeSchema.nullable(),
});
export type CoverPeriodDto = z.infer<typeof coverPeriodSchema>;

export const coverFreeResponseSchema = z.object({
  schoolId: z.string(),
  date: dateSchema,
  period: coverPeriodSchema.extend({
    /** With `acadCoverAssign`: the class's teacher that day, whether they signed in, and where attendance was last taken. */
    teacher: z.object({ staffId: z.string(), name: z.string().nullable() }).nullable().optional(),
    teacherSignedIn: z.boolean().nullable().optional(),
    attendanceTakenIn: z.string().nullable().optional(),
  }),
  signIn: coverSignInSourceSchema,
  /** Teachers signed in (when checked), not teaching or covering in an overlapping period, and not on approved leave. By name. */
  free: z.array(coverFreeStaffSchema),
});
export type CoverFreeResponseDto = z.infer<typeof coverFreeResponseSchema>;

export const coverOfferStatusSchema = z.enum(['open', 'taken', 'withdrawn']);
export type CoverOfferStatus = z.infer<typeof coverOfferStatusSchema>;

export const coverOfferResponseSchema = coverPeriodSchema.extend({
  offerId: z.string(),
  schoolId: z.string(),
  date: dateSchema,
  /** The classroom's teacher of record that day, when it has one. */
  absentStaffId: z.string().nullable(),
  offeredTo: z.array(z.object({ staffId: z.string(), name: z.string().nullable() })),
  status: coverOfferStatusSchema,
  /** Set once taken: the substitute for that date and period. */
  substitute: z.object({ staffId: z.string(), name: z.string().nullable(), acceptedAt: z.string() }).nullable(),
  offeredAt: z.string(),
  withdrawnAt: z.string().nullable(),
  /** The accepted cover that was cancelled: who had it. Null otherwise. The offer then reads `withdrawn`. */
  released: z.object({ staffId: z.string(), name: z.string().nullable(), acceptedAt: z.string(), releasedAt: z.string() }).nullable().optional(),
  /** `release` and `assign`: whether the message to the substitute was queued. */
  substituteNotified: z.boolean().optional(),
  /** Ask and `remind`, while `acadCoverAssign` is on: whether the message to the asked teachers was queued. */
  teachersNotified: z.boolean().optional(),
  /** When the asked teachers were last asked again. */
  remindedAt: z.string().nullable().optional(),
  version: z.number().int().min(1),
});
export type CoverOfferResponseDto = z.infer<typeof coverOfferResponseSchema>;

export const coverOfferListResponseSchema = z.object({
  schoolId: z.string(),
  date: dateSchema,
  items: z.array(coverOfferResponseSchema),
});
export type CoverOfferListResponseDto = z.infer<typeof coverOfferListResponseSchema>;
