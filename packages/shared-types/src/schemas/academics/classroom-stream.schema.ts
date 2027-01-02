/**
 * #2379 — the classroom stream: one paged read of a class section's posts
 * (classwork, notices aimed at it, class diary notes), newest first, and the
 * comments under a post.
 */
import { z } from 'zod';
import { isoDateSchema } from '../common';
import { classworkAttachmentSchema, classworkItemTypeSchema } from './classwork.schema';
import { noticeAudienceSchema } from './notice.schema';

export const STREAM_POST_KINDS = ['classwork', 'notice', 'diary'] as const;
export const streamPostKindSchema = z.enum(STREAM_POST_KINDS);
export type StreamPostKind = z.infer<typeof streamPostKindSchema>;

export const STREAM_COMMENT_MAX = 1000;
export const STREAM_PAGE_MAX = 50;

const pageFields = {
  schoolId: z.string().uuid(),
  /** `nextCursor` of the page before. */
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(STREAM_PAGE_MAX).default(20),
};

export const classroomStreamQuerySchema = z.object(pageFields);
export type ClassroomStreamQueryDto = z.infer<typeof classroomStreamQuerySchema>;

export const streamSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type StreamSchoolQueryDto = z.infer<typeof streamSchoolQuerySchema>;

export const createStreamCommentSchema = z.object({ text: z.string().trim().min(1).max(STREAM_COMMENT_MAX) });
export type CreateStreamCommentDto = z.infer<typeof createStreamCommentSchema>;

export const streamCommentVisibilitySchema = z.object({ hidden: z.boolean() });
export type StreamCommentVisibilityDto = z.infer<typeof streamCommentVisibilitySchema>;

export const streamPostSchema = z.object({
  kind: streamPostKindSchema,
  /** The classwork itemId, the noticeId, or the diary note's date. */
  postId: z.string(),
  postedAt: isoDateSchema,
  authorId: z.string(),
  /** Who posted it; kept after they leave. */
  authorName: z.string().optional(),
  /** Their role when they posted; absent on posts written before it was kept. */
  authorRole: z.string().optional(),
  /** The classroom's course; absent when it has none. */
  courseName: z.string().optional(),
  /** Classwork and notices. */
  title: z.string().optional(),
  /** The classwork description, the notice body or the diary note. */
  text: z.string().optional(),
  classwork: z.object({
    type: classworkItemTypeSchema,
    dueDate: z.string().optional(),
    possiblePoints: z.number().optional(),
    topicName: z.string().optional(),
    attachments: z.array(classworkAttachmentSchema).optional(),
  }).optional(),
  notice: z.object({ requiresAck: z.boolean(), audience: noticeAudienceSchema.optional() }).optional(),
  diary: z.object({ date: z.string(), homework: z.string().optional() }).optional(),
  /** Whether this kind of post takes comments, and whether the caller may write one. */
  commentsOpen: z.boolean(),
  canComment: z.boolean(),
  commentCount: z.number().int().min(0),
});
export type StreamPostDto = z.infer<typeof streamPostSchema>;

export const classroomStreamSchema = z.object({
  sectionId: z.string(),
  items: z.array(streamPostSchema),
  /** Absent on the last page. */
  nextCursor: z.string().optional(),
});
export type ClassroomStreamDto = z.infer<typeof classroomStreamSchema>;

export const streamCommentSchema = z.object({
  commentId: z.string(),
  text: z.string(),
  authorId: z.string(),
  authorName: z.string().optional(),
  authorRole: z.string().optional(),
  createdAt: isoDateSchema,
  /** The caller wrote it, so may delete it. */
  mine: z.boolean(),
  /** School leaders only: hidden from everyone else. */
  hidden: z.boolean().optional(),
});
export type StreamCommentDto = z.infer<typeof streamCommentSchema>;

export const streamCommentListSchema = z.object({
  items: z.array(streamCommentSchema),
  nextCursor: z.string().optional(),
});
export type StreamCommentListDto = z.infer<typeof streamCommentListSchema>;
