import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, invalidCursorError, queryEveryPage } from '@app/common-utils';
import {
  STREAM_POST_KINDS,
  type ClassroomStreamDto,
  type ClassroomStreamQueryDto,
  type CreateStreamCommentDto,
  type StreamCommentDto,
  type StreamCommentListDto,
  type StreamPostDto,
  type StreamPostKind,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { AuthorStamp } from '../common/author-stamp';
import { assertSectionOpen } from '../common/section-state';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { ClassworkItem } from '../common/entities/classwork.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { Student } from '../common/entities/student.entity';
import { sectionEnrollmentKey, type SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { readyAttachments } from '../common/mappers/classwork.mapper';
import type { NoticeEntity } from '../notices/notices.service';
import type { DiaryEntryEntity } from '../diary/diary.service';

export interface StreamCommentEntity extends BaseEntity {
  entityType: 'STREAM_COMMENT';
  schoolId: string;
  sectionId: string;
  postKind: StreamPostKind;
  postId: string;
  commentId: string;
  text: string;
  authorName?: string;
  authorRole?: string;
  /**
   * A family author's children in this classroom when they wrote it (a
   * student's own record, or a guardian's linked children). Other families see
   * the comment only when they share one of these children.
   */
  authorStudentIds?: string[];
  hidden?: boolean;
  isActive: boolean;
}

/** School leaders: they hide comments, and may comment in any classroom. */
const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
/** The roles that write as staff: leaders and the classroom's teachers. */
const STAFF_AUTHOR_ROLES = new Set([...LEADER_ROLES, 'Teacher']);

interface Caller {
  role?: string;
  family: boolean;
  leader: boolean;
  /** A leader or a teacher of this classroom, or a family with a child in it. */
  member: boolean;
  /** Families: their children enrolled in this classroom. */
  studentIds: string[];
  section: CourseSection;
  userId: string;
}

/** A post the caller may see, before its comment counts are read. */
type Post = Omit<StreamPostDto, 'commentCount' | 'canComment'>;

/**
 * #2379 — a classroom's posts as one stream: published classwork, published
 * notices aimed at the classroom (its id or its grade) and class diary notes,
 * newest first. Drafts and posts not yet live are in nobody's stream; a family
 * reads only a classroom a linked student is enrolled in. Homework (classwork
 * and diary) takes comments from the classroom's families and students, its
 * teachers and school leaders; a notice only when it says `allowComments`.
 * Comments are per classroom: a grade-wide notice has one thread in each.
 * Off (404) until `acadClassroomStream` is on.
 */
@Injectable()
export class ClassroomStreamService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly audit: AcademicAuditService,
  ) {}

  async feed(sectionId: string, query: ClassroomStreamQueryDto, context: RequestContext): Promise<ClassroomStreamDto> {
    await this.assertOn(context);
    const { client, caller } = await this.enter(query.schoolId, sectionId, context);
    const after = query.cursor ? decodeCursor(query.cursor) : undefined;
    const now = new Date();
    const posts = (await Promise.all([
      this.classworkPosts(client, query.schoolId, sectionId, context),
      this.noticePosts(client, caller, query.schoolId, context, now),
      this.diaryPosts(client, query.schoolId, sectionId, context),
    ])).flat()
      // One total order over all kinds: time, then kind and id, so a page boundary never skips or repeats.
      .sort((a, b) => compare(positionOf(b), positionOf(a)))
      .filter((p) => !after || compare(positionOf(p), after) < 0);

    const page = posts.slice(0, query.limit);
    // The same comments the caller would list, so a count never hints at comments they cannot read.
    const counts = await Promise.all(page.map(async (p) =>
      (await this.commentRows(client, query.schoolId, sectionId, p.kind, p.postId, context)).filter((c) => visibleTo(c, caller)).length));
    const names = await this.authorNames(page.filter((p) => !p.authorName).map((p) => p.authorId), context);
    return {
      sectionId,
      items: page.map((p, i) => ({ ...p, ...(!p.authorName && names.get(p.authorId) && { authorName: names.get(p.authorId) }), ...(caller.section.courseName && { courseName: caller.section.courseName }), commentCount: counts[i], canComment: p.commentsOpen && caller.member })),
      ...(posts.length > page.length && { nextCursor: encodeCursor(positionOf(page[page.length - 1])) }),
    };
  }

  async comments(sectionId: string, kind: string, postId: string, query: ClassroomStreamQueryDto, context: RequestContext): Promise<StreamCommentListDto> {
    await this.assertOn(context);
    const { client, caller } = await this.enter(query.schoolId, sectionId, context);
    const post = await this.post(client, caller, query.schoolId, sectionId, kind, postId, context);
    const after = query.cursor ? decodeCursor(query.cursor).k : undefined;
    const rows = (await this.commentRows(client, query.schoolId, sectionId, post.kind, post.postId, context))
      .filter((c) => visibleTo(c, caller) && (!after || c.commentId > after));
    const page = rows.slice(0, query.limit);
    return {
      items: page.map((c) => toCommentDto(c, caller, context)),
      ...(rows.length > page.length && { nextCursor: encodeCursor({ t: '', k: page[page.length - 1].commentId }) }),
    };
  }

  async addComment(sectionId: string, kind: string, postId: string, schoolId: string, dto: CreateStreamCommentDto, context: RequestContext): Promise<StreamCommentDto> {
    await this.assertOn(context);
    const { client, caller } = await this.enter(schoolId, sectionId, context);
    const post = await this.post(client, caller, schoolId, sectionId, kind, postId, context);
    if (!post.commentsOpen) {
      throw new ForbiddenException({ code: 'STREAM_COMMENTS_CLOSED', message: 'This post does not take comments' });
    }
    if (!caller.member) {
      throw new ForbiddenException({ code: 'STREAM_COMMENT_NOT_ALLOWED', message: 'Only this classroom\'s teachers, students and families, and school leaders, comment here' });
    }
    await this.assertWritable(client, caller, schoolId, context, 'stream.comments.create');

    const now = new Date();
    const commentId = `${now.getTime().toString(36).padStart(9, '0')}-${randomUUID()}`;
    const authorName = await this.identityClient.displayNameOf(context.userId, context);
    const row: StreamCommentEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.streamComment(schoolId, sectionId, post.kind, post.postId, commentId),
      entityType: 'STREAM_COMMENT',
      schoolId,
      sectionId,
      postKind: post.kind,
      postId: post.postId,
      commentId,
      text: dto.text,
      ...(authorName && { authorName }),
      ...(caller.role && { authorRole: caller.role }),
      ...(caller.family && { authorStudentIds: caller.studentIds }),
      isActive: true,
      createdAt: now.toISOString(),
      createdBy: context.userId,
      updatedAt: now.toISOString(),
      updatedBy: context.userId,
      version: 1,
    };
    await this.dynamoDb.putItem(client, row);
    return toCommentDto(row, caller, context);
  }

  /** The author's own comment, soft-deleted. A leader hides other people's instead. */
  async deleteComment(sectionId: string, kind: string, postId: string, commentId: string, schoolId: string, context: RequestContext): Promise<void> {
    await this.assertOn(context);
    const { client, caller } = await this.enter(schoolId, sectionId, context);
    const post = await this.post(client, caller, schoolId, sectionId, kind, postId, context);
    const comment = await this.comment(client, caller, schoolId, sectionId, post, commentId, context);
    if (comment.createdBy !== context.userId) {
      throw new ForbiddenException({ code: 'STREAM_COMMENT_NOT_YOURS', message: 'You delete only your own comments' });
    }
    await this.assertWritable(client, caller, schoolId, context, 'stream.comments.delete');
    await this.dynamoDb.updateItem(
      client, context.tenantId, comment.entityKey,
      'SET isActive = :off, updatedAt = :now, updatedBy = :by, #version = #version + :one',
      { ':off': false, ':now': new Date().toISOString(), ':by': context.userId, ':one': 1 },
      'attribute_exists(entityKey)',
      { '#version': 'version' },
    );
  }

  /** A school leader hides a comment from everyone but leaders, or shows it again. Audited. */
  async setHidden(sectionId: string, kind: string, postId: string, commentId: string, schoolId: string, hidden: boolean, context: RequestContext): Promise<StreamCommentDto> {
    await this.assertOn(context);
    const { client, caller } = await this.enter(schoolId, sectionId, context);
    if (!caller.leader) {
      throw new ForbiddenException({ code: 'STREAM_HIDE_NOT_ALLOWED', message: 'Only a school leader hides comments' });
    }
    const post = await this.post(client, caller, schoolId, sectionId, kind, postId, context);
    const comment = await this.comment(client, caller, schoolId, sectionId, post, commentId, context);
    if (!!comment.hidden === hidden) return toCommentDto(comment, caller, context);
    await this.assertWritable(client, caller, schoolId, context, 'stream.comments.visibility');
    await this.audit.commit(client, context, [{
      Update: {
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: comment.entityKey },
        UpdateExpression: 'SET #hidden = :hidden, updatedAt = :now, updatedBy = :by, #version = #version + :one',
        ConditionExpression: '#version = :was AND isActive = :on',
        ExpressionAttributeNames: { '#version': 'version', '#hidden': 'hidden' },
        ExpressionAttributeValues: { ':hidden': hidden, ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':was': comment.version, ':on': true },
      },
    }], [{
      schoolId,
      action: hidden ? 'STREAM_COMMENT_HIDDEN' : 'STREAM_COMMENT_SHOWN',
      target: { type: 'stream_comment', id: `${sectionId}#${post.kind}#${post.postId}#${commentId}` },
      before: { hidden: !!comment.hidden },
      after: { hidden },
    }]).catch((error) => {
      const name = (error as { name?: string }).name;
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'STREAM_COMMENT_CHANGED', message: 'The comment changed meanwhile; read it again and retry', meta: { commentId } });
      }
      throw error;
    });
    return toCommentDto({ ...comment, hidden }, caller, context);
  }

  /** Posts written before the name was kept: one read per person on the page, not per post. */
  private async authorNames(authorIds: string[], context: RequestContext): Promise<Map<string, string | undefined>> {
    return new Map(await Promise.all([...new Set(authorIds)].map(async (id) =>
      [id, await this.identityClient.displayNameOf(id, context)] as const)));
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadClassroomStream', context.tenantId))) {
      throw new NotFoundException({ code: 'STREAM_DISABLED', message: 'The classroom stream is not turned on for this school' });
    }
  }

  /** The caller's place in the classroom; a classroom they may not read is 403, as for classwork. */
  private async enter(schoolId: string, sectionId: string, context: RequestContext): Promise<{ client: DynamoDBDocumentClient; caller: Caller }> {
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    const family = scope.type === 'student' || role === 'Parent' || role === 'Student';
    let studentIds: string[] = [];
    if (family) {
      const linked = scope.studentIds ?? [];
      const rows = await Promise.all(linked.map((studentId) =>
        this.dynamoDb.getItem<SectionEnrollment>(client, context.tenantId, sectionEnrollmentKey(schoolId, sectionId, studentId))));
      studentIds = linked.filter((_, i) => rows[i]?.isActive === true);
    }
    if (family ? studentIds.length === 0 : !this.dataScope.isSectionInScope(scope, sectionId)) throw outOfScope();
    // A school scope admits any section id, so the classroom must exist at this school.
    const section = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section || section.isActive === false || (section.entityType ?? 'SECTION') !== 'SECTION') throw outOfScope();
    const leader = !family && !!role && LEADER_ROLES.has(role) && scope.type === 'school';
    const teacher = !family && role === 'Teacher' && scope.type === 'section';
    return { client, caller: { role, family, leader, member: family || leader || teacher, studentIds, section, userId: context.userId } };
  }

  /** A closed classroom (its own flag) or an archived school takes no comment writes. */
  private async assertWritable(client: DynamoDBDocumentClient, caller: Caller, schoolId: string, context: RequestContext, route: string): Promise<void> {
    await assertSectionOpen(this.dynamoDb, context, schoolId, caller.section.sectionId, route, caller.section);
    // Comment routes ask for a read permission, so the guard does not check this for them.
    const result = await this.identityClient.checkPermission(context.userId, 'classwork', 'create', schoolId, {
      tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role!,
    });
    if (result.reason === 'SCHOOL_ARCHIVED') {
      throw new ConflictException({ code: 'SCHOOL_ARCHIVED', message: 'This school is archived and read-only. A TenantAdmin can unarchive it.' });
    }
  }

  private async classworkPosts(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<Post[]> {
    const rows = await this.prefix<ClassworkItem>(client, context, EntityKeyBuilder.classwork(schoolId, sectionId, ''));
    return rows.filter(isLiveClasswork).map(classworkPost);
  }

  private async diaryPosts(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<Post[]> {
    if (!(await academicFlagOn('acadDiary', context.tenantId))) return [];
    const rows = await this.prefix<DiaryEntryEntity>(client, context, `DIARY#${schoolId}#${sectionId}#`);
    return rows.filter(isLiveDiary).map(diaryPost);
  }

  private async noticePosts(client: DynamoDBDocumentClient, caller: Caller, schoolId: string, context: RequestContext, now: Date): Promise<Post[]> {
    if (!(await academicFlagOn('acadNotices', context.tenantId))) return [];
    const rows = await this.prefix<NoticeEntity>(client, context, EntityKeyBuilder.notice(schoolId, ''));
    const aimed = rows.filter((n) => isLiveNotice(n, now) && aimedAt(n, caller.section));
    const grades = await this.familyGrades(client, caller, aimed, context);
    return aimed.filter((n) => familySees(caller, n, grades)).map(noticePost);
  }

  /** One post as the feed would show it to this caller; anything else is 404, so ids cannot be probed. */
  private async post(client: DynamoDBDocumentClient, caller: Caller, schoolId: string, sectionId: string, kind: string, postId: string, context: RequestContext): Promise<Post> {
    const notFound = () => new NotFoundException({ code: 'STREAM_POST_NOT_FOUND', message: 'No such post in this classroom' });
    // `#` separates key parts, so an id holding one would name another row.
    if (!(STREAM_POST_KINDS as readonly string[]).includes(kind) || postId.includes('#')) throw notFound();
    const get = <T>(key: string) => this.dynamoDb.getItem<T>(client, context.tenantId, key, true);
    if (kind === 'classwork') {
      const item = await get<ClassworkItem>(EntityKeyBuilder.classwork(schoolId, sectionId, postId));
      if (!item || !isLiveClasswork(item)) throw notFound();
      return classworkPost(item);
    }
    if (kind === 'diary') {
      if (!(await academicFlagOn('acadDiary', context.tenantId))) throw notFound();
      const entry = await get<DiaryEntryEntity>(EntityKeyBuilder.diaryEntry(schoolId, sectionId, postId));
      if (!entry || !isLiveDiary(entry)) throw notFound();
      return diaryPost(entry);
    }
    if (!(await academicFlagOn('acadNotices', context.tenantId))) throw notFound();
    const notice = await get<NoticeEntity>(EntityKeyBuilder.notice(schoolId, postId));
    if (!notice || !isLiveNotice(notice, new Date()) || !aimedAt(notice, caller.section)) throw notFound();
    if (!familySees(caller, notice, await this.familyGrades(client, caller, [notice], context))) throw notFound();
    return noticePost(notice);
  }

  /** The grades of a family's children in this classroom, read only when a grade notice needs them. */
  private async familyGrades(client: DynamoDBDocumentClient, caller: Caller, notices: NoticeEntity[], context: RequestContext): Promise<Set<string>> {
    if (!caller.family || !notices.some((n) => n.gradeLevels && !n.sectionIds?.includes(caller.section.sectionId))) return new Set();
    const students = await Promise.all(caller.studentIds.map((id) =>
      this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(id))));
    return new Set(students.flatMap((s) => (s?.currentGradeLevel && s.status !== 'inactive' ? [s.currentGradeLevel] : [])));
  }

  private async commentRows(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, kind: StreamPostKind, postId: string, context: RequestContext): Promise<StreamCommentEntity[]> {
    const rows = await this.prefix<StreamCommentEntity>(client, context, EntityKeyBuilder.streamCommentPrefix(schoolId, sectionId, kind, postId));
    return rows.filter((c) => c.entityType === 'STREAM_COMMENT' && c.isActive === true).sort((a, b) => (a.commentId < b.commentId ? -1 : 1));
  }

  /** One comment by id; one the caller cannot list is 404 (their own excepted), so ids cannot be probed. */
  private async comment(client: DynamoDBDocumentClient, caller: Caller, schoolId: string, sectionId: string, post: Post, commentId: string, context: RequestContext): Promise<StreamCommentEntity> {
    if (commentId.includes('#')) throw commentNotFound(commentId);
    const row = await this.dynamoDb.getItem<StreamCommentEntity>(client, context.tenantId, EntityKeyBuilder.streamComment(schoolId, sectionId, post.kind, post.postId, commentId), true);
    if (!row || row.isActive !== true || row.entityType !== 'STREAM_COMMENT') throw commentNotFound(commentId);
    if (row.createdBy !== context.userId && !visibleTo(row, caller)) throw commentNotFound(commentId);
    return row;
  }

  private prefix<T>(client: DynamoDBDocumentClient, context: RequestContext, keyPrefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, keyPrefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }
}

/** Published only: a draft, or a scheduled item the publisher has not reached, is not a post yet. */
function isLiveClasswork(i: ClassworkItem): boolean {
  return i.entityType === 'CLASSWORK' && i.status === 'published';
}

function isLiveDiary(e: DiaryEntryEntity): boolean {
  return e.entityType === 'DIARY_ENTRY' && e.isActive === true;
}

function isLiveNotice(n: NoticeEntity, now: Date): boolean {
  return n.entityType === 'NOTICE' && n.isActive !== false && n.status === 'published'
    && !!n.publishAt && Date.parse(n.publishAt) <= now.getTime()
    && (!n.expiresAt || Date.parse(n.expiresAt) > now.getTime());
}

/** Aimed at the classroom by its id or its grade. Whole-school and tag or group notices stay on the notice board. */
function aimedAt(n: NoticeEntity, section: CourseSection): boolean {
  if (n.audience === 'staff') return false;
  return !!n.sectionIds?.includes(section.sectionId) || (!!section.gradeLevel && !!n.gradeLevels?.includes(section.gradeLevel));
}

/** A grade notice reaches a family only for a child of that grade, as on the notice board. */
function familySees(caller: Caller, n: NoticeEntity, grades: Set<string>): boolean {
  return !caller.family || !!n.sectionIds?.includes(caller.section.sectionId) || !!n.gradeLevels?.some((g) => grades.has(g));
}

function authorOf(row: AuthorStamp): AuthorStamp {
  return { ...(row.authorName && { authorName: row.authorName }), ...(row.authorRole && { authorRole: row.authorRole }) };
}

function classworkPost(i: ClassworkItem): Post {
  const attachments = readyAttachments(i.attachments);
  return {
    kind: 'classwork',
    postId: i.itemId,
    postedAt: new Date(i.publishedAt ?? i.createdAt).toISOString(),
    authorId: i.createdBy,
    ...authorOf(i),
    title: i.title,
    ...(i.description && { text: i.description }),
    classwork: {
      type: i.type,
      ...(i.dueDate && { dueDate: i.dueDate }),
      ...(typeof i.possiblePoints === 'number' && { possiblePoints: i.possiblePoints }),
      ...(i.topicName && { topicName: i.topicName }),
      ...(attachments.length && { attachments }),
    },
    commentsOpen: true,
  };
}

function noticePost(n: NoticeEntity): Post {
  return {
    kind: 'notice',
    postId: n.noticeId,
    postedAt: new Date(n.publishAt!).toISOString(),
    authorId: n.createdBy,
    ...authorOf(n),
    title: n.title,
    text: n.body,
    notice: { requiresAck: n.requiresAck, audience: n.audience },
    commentsOpen: n.allowComments === true,
  };
}

function diaryPost(e: DiaryEntryEntity): Post {
  return {
    kind: 'diary',
    postId: e.date,
    postedAt: new Date(e.createdAt).toISOString(),
    authorId: e.createdBy,
    ...authorOf(e),
    text: e.note,
    diary: { date: e.date, ...(e.homework && { homework: e.homework }) },
    commentsOpen: true,
  };
}

/**
 * Who reads a comment. Staff: all of it, hidden ones for leaders only. A family
 * (guardian or student): staff comments, their own, and those of the family
 * that shares a child of theirs in this classroom (the child, or the child's
 * other guardians). Another family's comment is left out altogether, so no other
 * child's name, id or guardian reaches them, in the list or in the counts.
 * A family comment with no children recorded reaches no other family.
 */
function visibleTo(c: StreamCommentEntity, caller: Caller): boolean {
  if (!caller.family) return caller.leader || !c.hidden;
  if (c.hidden) return false;
  if (c.createdBy === caller.userId) return true;
  if (c.authorStudentIds) return c.authorStudentIds.some((id) => caller.studentIds.includes(id));
  return !!c.authorRole && STAFF_AUTHOR_ROLES.has(c.authorRole);
}

function toCommentDto(c: StreamCommentEntity, caller: Caller, context: RequestContext): StreamCommentDto {
  return {
    commentId: c.commentId,
    text: c.text,
    authorId: c.createdBy,
    ...(c.authorName && { authorName: c.authorName }),
    ...(c.authorRole && { authorRole: c.authorRole }),
    createdAt: c.createdAt,
    mine: c.createdBy === context.userId,
    ...(caller.leader && c.hidden && { hidden: true }),
  };
}

/** A place in the stream: the post's time, then `kind:postId`. Comments use `k` alone. */
interface Position { t: string; k: string }

function positionOf(p: Post): Position {
  return { t: p.postedAt, k: `${p.kind}:${p.postId}` };
}

function compare(a: Position, b: Position): number {
  if (a.t !== b.t) return a.t < b.t ? -1 : 1;
  return a.k === b.k ? 0 : a.k < b.k ? -1 : 1;
}

/** Sealed at the edge by OpaqueCursorInterceptor. */
function encodeCursor(p: Position): string {
  return Buffer.from(JSON.stringify(p)).toString('base64');
}

function decodeCursor(cursor: string): Position {
  try {
    const p = JSON.parse(Buffer.from(cursor, 'base64').toString()) as Position;
    if (typeof p?.t === 'string' && typeof p.k === 'string') return p;
  } catch {
    // falls through to the refusal
  }
  throw invalidCursorError();
}

function outOfScope(): ForbiddenException {
  return new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
}

function commentNotFound(commentId: string): NotFoundException {
  return new NotFoundException({ code: 'STREAM_COMMENT_NOT_FOUND', message: 'No such comment on this post', meta: { commentId } });
}
