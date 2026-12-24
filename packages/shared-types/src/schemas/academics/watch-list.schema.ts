/**
 * #2499 — the counselor's watch list: students a counselor added, and students
 * who match a line the school sets. Each entry says which.
 */
import { z } from 'zod';

export const watchListRulesSchema = z.object({
  /** Attendance this academic year on marked school days is below this percent. */
  attendanceBelowPct: z.number().int().min(1).max(100).optional(),
  /** Absent school days this calendar month are at or above this many. */
  absentDaysThisMonth: z.number().int().min(1).max(31).optional(),
}).strict();

export const WATCH_LIST_VIEWER_ROLES = ['Principal', 'VicePrincipal'] as const;

export const watchListSettingsSchema = z.object({
  rules: watchListRulesSchema,
  viewers: z.array(z.enum(WATCH_LIST_VIEWER_ROLES)).max(WATCH_LIST_VIEWER_ROLES.length),
  /** 0 before the school saves any; a save sends the version it read. */
  version: z.number().int().min(0),
});

export const watchListAddSchema = z.object({ schoolId: z.string().uuid() }).strict();

export const watchListReasonSchema = z.discriminatedUnion('rule', [
  z.object({ rule: z.literal('added'), addedBy: z.string(), addedByName: z.string().optional(), addedAt: z.string(), mine: z.boolean() }),
  z.object({ rule: z.literal('attendance_below'), value: z.number(), line: z.number() }),
  z.object({ rule: z.literal('absent_days'), value: z.number(), line: z.number() }),
]);

export const watchListItemSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  gradeLevel: z.string().optional(),
  /** The letter of the student's class ("A" of 10 A), where a classroom says it. */
  sectionLetter: z.string().optional(),
  reasons: z.array(watchListReasonSchema),
});

export const watchListResponseSchema = z.object({
  date: z.string(),
  /** Some attendance could not be read: a rule may be missing students. */
  partial: z.literal(true).optional(),
  rules: watchListRulesSchema,
  items: z.array(watchListItemSchema),
  total: z.number().int(),
  /** Students on the list that the caller added themselves. */
  mineTotal: z.number().int(),
  hasMore: z.boolean(),
  lastEvaluatedKey: z.string().optional(),
});

export const watchListClassCountsSchema = z.object({
  items: z.array(z.object({ sectionId: z.string(), count: z.number().int() })),
  partial: z.literal(true).optional(),
});

export type WatchListRules = z.infer<typeof watchListRulesSchema>;
export type WatchListSettings = z.infer<typeof watchListSettingsSchema>;
export type WatchListReason = z.infer<typeof watchListReasonSchema>;
export type WatchListItem = z.infer<typeof watchListItemSchema>;
export type WatchListResponse = z.infer<typeof watchListResponseSchema>;
export type WatchListClassCounts = z.infer<typeof watchListClassCountsSchema>;
