/**
 * #1779 — a school's notice board: circulars for the whole school, its
 * staff, or its families (optionally only some grades or classrooms), with
 * a publish time, an expiry, and read and acknowledge receipts.
 */
import { z } from 'zod';
import { isoDateSchema } from '../common';

export const NOTICE_AUDIENCES = ['school', 'staff', 'families'] as const;
export const noticeAudienceSchema = z.enum(NOTICE_AUDIENCES);
export type NoticeAudience = z.infer<typeof noticeAudienceSchema>;

export const NOTICE_STATUSES = ['draft', 'published', 'withdrawn'] as const;
export const noticeStatusSchema = z.enum(NOTICE_STATUSES);
export type NoticeStatus = z.infer<typeof noticeStatusSchema>;

const gradeLevelsSchema = z.array(z.string().trim().min(1).max(20)).min(1).max(30);
const sectionIdsSchema = z.array(z.string().uuid()).min(1).max(50);
const tagIdsSchema = z.array(z.string().uuid()).min(1).max(10);
const groupIdsSchema = z.array(z.string().uuid()).min(1).max(10);

const noticeFields = {
  title: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(5000),
  audience: noticeAudienceSchema,
  /** Families only in these grades (the school's own grade codes); staff always see the notice. */
  gradeLevels: gradeLevelsSchema.optional(),
  /** Families only of students in these classrooms; staff always see the notice. */
  sectionIds: sectionIdsSchema.optional(),
  /** Families only of students holding one of these tags when the notice is published. */
  tagIds: tagIdsSchema.optional(),
  /** Families only of students in one of these saved groups when the notice is published. */
  groupIds: groupIdsSchema.optional(),
  /** When readers first see it; now when left out. */
  publishAt: isoDateSchema.optional(),
  expiresAt: isoDateSchema.optional(),
  requiresAck: z.boolean().optional(),
  /** #2379 — whether the classroom stream takes comments under this notice; off when left out. */
  allowComments: z.boolean().optional(),
};

const narrowingFitsAudience = (v: { audience?: NoticeAudience; gradeLevels?: string[]; sectionIds?: string[]; tagIds?: string[]; groupIds?: string[] }) =>
  v.audience !== 'staff' || (v.gradeLevels === undefined && v.sectionIds === undefined && v.tagIds === undefined && v.groupIds === undefined);
const expiresAfterPublish = (v: { publishAt?: string; expiresAt?: string }) =>
  !v.publishAt || !v.expiresAt || v.expiresAt > v.publishAt;

export const noticeSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type NoticeSchoolQueryDto = z.infer<typeof noticeSchoolQuerySchema>;

export const createNoticeSchema = z.object({
  ...noticeFields,
  /** False keeps it a draft. */
  publish: z.boolean().default(true),
}).refine(narrowingFitsAudience, { message: 'A staff notice has no grade or classroom filter', path: ['audience'] })
  .refine(expiresAfterPublish, { message: 'expiresAt is after publishAt', path: ['expiresAt'] });
export type CreateNoticeDto = z.infer<typeof createNoticeSchema>;

export const updateNoticeSchema = z.object({
  title: noticeFields.title.optional(),
  body: noticeFields.body.optional(),
  audience: noticeAudienceSchema.optional(),
  gradeLevels: gradeLevelsSchema.nullable().optional(),
  sectionIds: sectionIdsSchema.nullable().optional(),
  tagIds: tagIdsSchema.nullable().optional(),
  groupIds: groupIdsSchema.nullable().optional(),
  publishAt: isoDateSchema.optional(),
  expiresAt: isoDateSchema.nullable().optional(),
  requiresAck: z.boolean().optional(),
  allowComments: z.boolean().optional(),
  action: z.enum(['publish', 'withdraw']).optional(),
  /** The version the caller read; a stale one is 409. */
  version: z.number().int().positive(),
});
export type UpdateNoticeDto = z.infer<typeof updateNoticeSchema>;

export const noticeListQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** `manage`: every notice, drafts and withdrawn ones included (notice managers only). */
  view: z.enum(['mine', 'manage']).default('mine'),
});
export type NoticeListQueryDto = z.infer<typeof noticeListQuerySchema>;

export const noticeResponseSchema = z.object({
  noticeId: z.string().uuid(),
  schoolId: z.string().uuid(),
  title: z.string(),
  body: z.string(),
  audience: noticeAudienceSchema,
  gradeLevels: z.array(z.string()).optional(),
  sectionIds: z.array(z.string()).optional(),
  tagIds: z.array(z.string()).optional(),
  groupIds: z.array(z.string()).optional(),
  /** Managers only: how many students the tag and group filters reached when published. */
  audienceStudentCount: z.number().int().min(0).optional(),
  status: noticeStatusSchema,
  publishAt: isoDateSchema.optional(),
  expiresAt: isoDateSchema.optional(),
  requiresAck: z.boolean(),
  allowComments: z.boolean().optional(),
  createdBy: z.string(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  version: z.number().int(),
  /** The caller's own receipt. */
  readAt: isoDateSchema.optional(),
  acknowledgedAt: isoDateSchema.optional(),
});
export type NoticeResponseDto = z.infer<typeof noticeResponseSchema>;

export const noticeListSchema = z.object({
  items: z.array(noticeResponseSchema),
  /** True when the read stopped at its page cap. */
  partial: z.boolean().optional(),
});
export type NoticeListDto = z.infer<typeof noticeListSchema>;

export const noticeReceiptsSchema = z.object({
  noticeId: z.string().uuid(),
  readCount: z.number().int().min(0),
  acknowledgedCount: z.number().int().min(0),
  items: z.array(z.object({
    userId: z.string(),
    role: z.string().optional(),
    readAt: isoDateSchema,
    acknowledgedAt: isoDateSchema.optional(),
  })),
});
export type NoticeReceiptsDto = z.infer<typeof noticeReceiptsSchema>;

/** #2369 — one person in a notice's audience, on the readers report (staff only). */
const noticeReaderPersonSchema = z.object({
  party: z.string(),
  kind: z.enum(['guardian', 'student', 'staff']),
  name: z.string(),
  /** Families: the students that bring this person into the audience. */
  students: z.array(z.object({ studentId: z.string(), name: z.string() })).optional(),
  /** Staff: their role at the school. */
  role: z.string().optional(),
});

export const noticeReadersSchema = z.object({
  noticeId: z.string().uuid(),
  audience: noticeAudienceSchema,
  requiresAck: z.boolean(),
  audienceCount: z.number().int().min(0),
  readCount: z.number().int().min(0),
  notReadCount: z.number().int().min(0),
  acknowledgedCount: z.number().int().min(0),
  read: z.array(noticeReaderPersonSchema.extend({ readAt: isoDateSchema, acknowledgedAt: isoDateSchema.optional() })),
  notRead: z.array(noticeReaderPersonSchema),
  /** Reads by people outside today's audience (a leader previewing, a family that has left). */
  otherReadCount: z.number().int().min(0),
  remindedToday: z.object({ date: z.string(), at: isoDateSchema, count: z.number().int().min(0) }).optional(),
  /** True when the school's staff list could not be read in full. */
  partial: z.boolean().optional(),
});
export type NoticeReadersDto = z.infer<typeof noticeReadersSchema>;

export const NOTICE_REMIND_STATUSES = ['sent', 'already_sent', 'nobody', 'disabled'] as const;
export const noticeRemindResultSchema = z.object({
  status: z.enum(NOTICE_REMIND_STATUSES),
  /** The school-day the reminder belongs to (school time zone). */
  date: z.string(),
  count: z.number().int().min(0),
  /** #2421, with `acadFormRemind` on: people reminded by this call (equals `count`). */
  sent: z.number().int().min(0).optional(),
  /** #2421: people still to read or acknowledge who were already reminded today, so not sent again. */
  skipped: z.number().int().min(0).optional(),
});
export type NoticeRemindResultDto = z.infer<typeof noticeRemindResultSchema>;
