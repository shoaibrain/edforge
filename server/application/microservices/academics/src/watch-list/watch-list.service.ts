import { ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type {
  WatchListClassCounts, WatchListItem, WatchListReason, WatchListResponse, WatchListRules, WatchListSettings,
} from '@aibrains/shared-types';
import { academicFlagOn, auditPut, decodeKey, encodeKey, queryEveryPage, type AcademicAuditEvent } from '@app/common-utils';
import { AttendanceService } from '../attendance/attendance.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { sectionLetter } from '../sections/class-teachers';
import { requestedRoleContext } from '../common/role-context';
import { reviewLocked } from '../common/guards/read-only-access.guard';

export interface WatchListEntry {
  tenantId: string;
  entityKey: string;
  entityType: 'WATCH_LIST_ENTRY';
  schoolId: string;
  studentId: string;
  addedBy: string;
  addedAt: string;
  endedAt?: string;
  isActive: boolean;
}

interface WatchListSettingsItem extends WatchListSettings {
  tenantId: string;
  entityKey: string;
  entityType: 'WATCH_LIST_SETTINGS';
  schoolId: string;
  updatedAt: string;
  updatedBy: string;
}

const entryPrefix = (schoolId: string, counselorId?: string) => `WATCH_ENTRY#${schoolId}#${counselorId ? `${counselorId}#` : ''}`;
const entryKey = (schoolId: string, counselorId: string, studentId: string) => `${entryPrefix(schoolId, counselorId)}${studentId}`;
const settingsKey = (schoolId: string) => `WATCH_SETTINGS#${schoolId}`;

/** What one caller may do with one school's list. */
interface Viewer {
  /** Sees every counselor's additions, not only their own. */
  all: boolean;
  counselor: boolean;
  admin: boolean;
}

/**
 * #2499 — the counselor's watch list. Who sees it: the counselors of the
 * school (school rules and their own additions), the tenant admin (all of
 * it, and no role rule refuses them a change), and a principal or vice principal only when the school lists that role.
 * Nobody else, ever: no other read of the platform says that a student is on it.
 *
 * Off (404 WATCH_LIST_DISABLED) until `acadWatchList` is on.
 */
@Injectable()
export class WatchListService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly attendance: AttendanceService,
    private readonly audit: AcademicAuditService,
  ) {}

  /** #2395 — not injected (Nest would try to resolve a function type); tests replace it. */
  isReviewLocked: (jwt: string) => Promise<boolean> = reviewLocked;

  async list(
    schoolId: string, options: { sectionId?: string; limit: number; offset: number }, context: RequestContext,
  ): Promise<WatchListResponse> {
    const { viewer, client, settings } = await this.open(schoolId, context);
    const listed = await this.listed(client, schoolId, settings.rules, viewer, context);
    let ids = [...listed.reasons.keys()];
    if (options.sectionId) {
      const inSection = new Set((await this.sectionEnrollments(client, schoolId, `${options.sectionId}#`, listed.academicYearId, context)).map((e) => e.studentId));
      ids = ids.filter((id) => inSection.has(id));
    }
    const names = await listed.namesOf(ids);
    const nameOf = (id: string) => names.get(id) || 'Unknown Student';
    ids.sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.localeCompare(b));
    const page = ids.slice(options.offset, options.offset + options.limit);
    const next = options.offset + page.length;
    const letters = await this.sectionLetters(client, schoolId, page, listed.academicYearId, context);
    const items: WatchListItem[] = page.map((studentId) => ({
      studentId,
      studentName: nameOf(studentId),
      gradeLevel: listed.gradeOf(studentId),
      ...(letters.has(studentId) && { sectionLetter: letters.get(studentId) }),
      reasons: listed.reasons.get(studentId)!,
    }));
    await this.nameAdders(items, context);
    return {
      date: listed.date,
      ...(listed.partial && { partial: true as const }),
      rules: settings.rules,
      items,
      total: ids.length,
      mineTotal: ids.filter((id) => listed.reasons.get(id)!.some((r) => r.rule === 'added' && r.mine)).length,
      hasMore: next < ids.length,
      ...(next < ids.length && { lastEvaluatedKey: encodeKey({ offset: next }) }),
    };
  }

  async classCounts(schoolId: string, context: RequestContext): Promise<WatchListClassCounts> {
    const { viewer, client, settings } = await this.open(schoolId, context);
    const listed = await this.listed(client, schoolId, settings.rules, viewer, context);
    const counts = new Map<string, Set<string>>();
    for (const e of await this.sectionEnrollments(client, schoolId, '', listed.academicYearId, context)) {
      if (!listed.reasons.has(e.studentId)) continue;
      counts.set(e.sectionId, (counts.get(e.sectionId) ?? new Set()).add(e.studentId));
    }
    return {
      items: [...counts].map(([sectionId, students]) => ({ sectionId, count: students.size })).sort((a, b) => a.sectionId.localeCompare(b.sectionId)),
      ...(listed.partial && { partial: true as const }),
    };
  }

  /** A counselor or the tenant admin adds a student enrolled at the school today. Adding twice changes nothing. */
  async add(schoolId: string, studentId: string, context: RequestContext): Promise<{ studentId: string; addedAt: string }> {
    const { viewer, client } = await this.open(schoolId, context);
    this.requireCounselorOrAdmin(viewer);
    const { members } = await this.attendance.watchListBasis(schoolId, {}, context);
    if (!members.has(studentId)) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No student with that id is enrolled at this school' });
    }
    const key = entryKey(schoolId, context.userId, studentId);
    const existing = await this.dynamoDBClient.getItem<WatchListEntry>(client, context.tenantId, key, true);
    if (existing?.isActive) return { studentId, addedAt: existing.addedAt };

    const addedAt = new Date().toISOString();
    const entry: WatchListEntry = {
      tenantId: context.tenantId, entityKey: key, entityType: 'WATCH_LIST_ENTRY',
      schoolId, studentId, addedBy: context.userId, addedAt, isActive: true,
    };
    try {
      await this.write(client, context, {
        Item: entry, ConditionExpression: 'attribute_not_exists(entityKey) OR isActive = :no', ExpressionAttributeValues: { ':no': false },
      }, { schoolId, action: 'watch_list.added', target: { type: 'watch_list_entry', id: studentId } });
    } catch (error) {
      const raced = await this.dynamoDBClient.getItem<WatchListEntry>(client, context.tenantId, key, true);
      if (raced?.isActive) return { studentId, addedAt: raced.addedAt };
      throw error;
    }
    return { studentId, addedAt };
  }

  /**
   * A counselor takes back their own addition; the tenant admin ends every
   * addition of the student at the school. The rows stay, ended.
   */
  async remove(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    const { viewer, client } = await this.open(schoolId, context);
    this.requireCounselorOrAdmin(viewer);
    const found = viewer.admin
      ? (await this.entries(client, entryPrefix(schoolId), context)).filter((e) => e.studentId === studentId)
      : [await this.dynamoDBClient.getItem<WatchListEntry>(client, context.tenantId, entryKey(schoolId, context.userId, studentId), true)];
    for (const entry of found) {
      if (!entry?.isActive) continue;
      await this.write(client, context, {
        Item: { ...entry, isActive: false, endedAt: new Date().toISOString() },
        ConditionExpression: 'isActive = :yes',
        ExpressionAttributeValues: { ':yes': true },
      }, { schoolId, action: 'watch_list.removed', target: { type: 'watch_list_entry', id: studentId } });
    }
  }

  async getSettings(schoolId: string, context: RequestContext): Promise<WatchListSettings> {
    const { viewer, settings } = await this.open(schoolId, context);
    this.requireAdmin(viewer);
    return settings;
  }

  async putSettings(schoolId: string, dto: WatchListSettings, context: RequestContext): Promise<WatchListSettings> {
    const { viewer, client, settings } = await this.open(schoolId, context);
    this.requireAdmin(viewer);
    const changed = () => new ConflictException({
      code: 'WATCH_LIST_SETTINGS_CHANGED', message: 'These settings changed since you read them', meta: { version: settings.version },
    });
    if (dto.version !== settings.version) throw changed();
    const next: WatchListSettings = { rules: dto.rules, viewers: [...new Set(dto.viewers)], version: settings.version + 1 };
    const item: WatchListSettingsItem = {
      tenantId: context.tenantId, entityKey: settingsKey(schoolId), entityType: 'WATCH_LIST_SETTINGS',
      schoolId, ...next, updatedAt: new Date().toISOString(), updatedBy: context.userId,
    };
    try {
      await this.write(client, context, {
        Item: item,
        ...(settings.version === 0
          ? { ConditionExpression: 'attribute_not_exists(entityKey)' }
          : { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': settings.version } }),
      }, {
        schoolId, action: 'watch_list.settings_changed', target: { type: 'watch_list_settings', id: schoolId },
        before: { rules: settings.rules, viewers: settings.viewers }, after: { rules: next.rules, viewers: next.viewers },
      });
    } catch (error) {
      if ((error as Error).name === 'TransactionCanceledException') throw changed();
      throw error;
    }
    return next;
  }

  /**
   * The switch, then the caller. The role is any role held at the school asked
   * for; an ended or revoked role is no role.
   */
  private async open(schoolId: string, context: RequestContext) {
    if (!(await academicFlagOn('acadWatchList', context.tenantId))) {
      throw new NotFoundException({ code: 'WATCH_LIST_DISABLED', message: 'The watch list is not turned on for this school', meta: { flag: 'acadWatchList' } });
    }
    const refused = () => new ForbiddenException({ code: 'WATCH_LIST_NOT_ALLOWED', message: 'The watch list is private to the counselor and school leaders' });
    const acting = requestedRoleContext();
    if (acting === 'Parent' || acting === 'Student') throw refused();

    const admin = context.role === 'TenantAdmin';
    let held: string[] = [];
    if (!admin) {
      const role = await this.identityClient.getUserRole(
        context.userId, schoolId,
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role } as unknown as RequestContext,
      ).catch(() => {
        throw new ServiceUnavailableException({ code: 'WATCH_LIST_ROLE_UNAVAILABLE', message: 'Your role at this school could not be read' });
      });
      if (!role) throw refused();
      held = role.roles ?? [role.role];
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const stored = await this.dynamoDBClient.getItem<WatchListSettingsItem>(client, context.tenantId, settingsKey(schoolId), true);
    const settings: WatchListSettings = stored
      ? { rules: stored.rules, viewers: stored.viewers, version: stored.version }
      : { rules: {}, viewers: [], version: 0 };
    const counselor = held.includes('Counselor');
    const listedRole = settings.viewers.some((r) => held.includes(r));
    // #2395: a review account reads as a principal and never sees welfare records.
    if ((!admin && !counselor && !listedRole) || (await this.isReviewLocked(context.jwtToken))) throw refused();
    const viewer: Viewer = { admin, counselor, all: admin || listedRole };
    return { viewer, client, settings };
  }

  private requireCounselorOrAdmin(viewer: Viewer): void {
    if (!viewer.counselor && !viewer.admin) {
      throw new ForbiddenException({ code: 'WATCH_LIST_COUNSELOR_ONLY', message: 'Only a counselor adds or removes students' });
    }
  }

  private requireAdmin(viewer: Viewer): void {
    if (!viewer.admin) {
      throw new ForbiddenException({ code: 'WATCH_LIST_ADMIN_ONLY', message: 'Only the tenant admin reads or changes the watch list rules' });
    }
  }

  /** Every enrolled student the caller's list holds, with why. */
  private async listed(client: DynamoDBDocumentClient, schoolId: string, rules: WatchListRules, viewer: Viewer, context: RequestContext) {
    const [basis, entries] = await Promise.all([
      this.attendance.watchListBasis(schoolId, rules, context),
      this.entries(client, entryPrefix(schoolId, viewer.all ? undefined : context.userId), context),
    ]);
    const reasons = new Map<string, WatchListReason[]>();
    const push = (studentId: string, reason: WatchListReason) => {
      if (basis.members.has(studentId)) reasons.set(studentId, [...(reasons.get(studentId) ?? []), reason]);
    };
    for (const e of entries.sort((a, b) => a.addedAt.localeCompare(b.addedAt))) {
      push(e.studentId, { rule: 'added', addedBy: e.addedBy, addedAt: e.addedAt, mine: e.addedBy === context.userId });
    }
    for (const [studentId, value] of basis.attendanceBelow) push(studentId, { rule: 'attendance_below', value, line: rules.attendanceBelowPct! });
    for (const [studentId, value] of basis.absentDays) push(studentId, { rule: 'absent_days', value, line: rules.absentDaysThisMonth! });
    return { ...basis, reasons, gradeOf: (studentId: string) => basis.members.get(studentId)?.gradeLevel };
  }

  private async entries(client: DynamoDBDocumentClient, prefix: string, context: RequestContext): Promise<WatchListEntry[]> {
    const rows = await queryEveryPage<WatchListEntry>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.query<WatchListEntry>(
        client, context.tenantId, prefix, undefined, undefined, undefined, limit, startKey, true,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    return rows.filter((r) => r.isActive);
  }

  private async sectionEnrollments(
    client: DynamoDBDocumentClient, schoolId: string, suffix: string, academicYearId: string, context: RequestContext,
  ): Promise<SectionEnrollment[]> {
    const rows = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${suffix}`, 'begins_with',
        'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    return rows.filter((r) => !r.academicYearId || r.academicYearId === academicYearId);
  }

  /**
   * The letter of each student's class: their register classroom's, else the
   * one letter all their classrooms of the year share.
   */
  private async sectionLetters(
    client: DynamoDBDocumentClient, schoolId: string, studentIds: string[], academicYearId: string, context: RequestContext,
  ): Promise<Map<string, string>> {
    const letters = new Map<string, string>();
    if (!studentIds.length) return letters;
    const [enrollments, sections] = await Promise.all([
      this.sectionEnrollments(client, schoolId, '', academicYearId, context),
      queryEveryPage<CourseSection>(async (startKey, limit) => {
        const page = await this.dynamoDBClient.queryGSI<CourseSection>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
          'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      }),
    ]);
    const rooms = new Map(sections.map((s) => [s.sectionId, s]));
    for (const studentId of studentIds) {
      const own = enrollments.filter((e) => e.studentId === studentId).map((e) => rooms.get(e.sectionId)).filter((s): s is CourseSection => !!s);
      const letterOf = (s: CourseSection) => (s.gradeLevel ? sectionLetter(s.sectionNumber ?? '', s.gradeLevel, s.courseName) : '');
      const register = own.find((s) => s.keepsDailyRegister === true);
      const found = new Set((register ? [register] : own).map(letterOf).filter(Boolean));
      if (found.size === 1) letters.set(studentId, [...found][0]);
    }
    return letters;
  }

  private async nameAdders(items: WatchListItem[], context: RequestContext): Promise<void> {
    const added = items.flatMap((i) => i.reasons).filter((r): r is Extract<WatchListReason, { rule: 'added' }> => r.rule === 'added' && !r.mine);
    const ids = [...new Set(added.map((r) => r.addedBy))];
    const names = new Map(await Promise.all(ids.map(async (id) => [id, await this.identityClient.getUserDisplayName(id, context).catch(() => undefined)] as const)));
    for (const r of added) {
      const name = names.get(r.addedBy);
      if (name) r.addedByName = name;
    }
  }

  /**
   * The row and its audit row together. The audit row is kept apart from the
   * academic audit (`GET /academics/audit`), which more roles read than may
   * see the list.
   */
  private async write(
    client: DynamoDBDocumentClient, context: RequestContext,
    put: { Item: object; ConditionExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Record<string, unknown> },
    event: AcademicAuditEvent,
  ): Promise<void> {
    const table = this.dynamoDBClient.getTableName();
    const row = this.audit.row(context, event);
    const audit = {
      ...row,
      entityKey: `AUDIT#WATCH#${event.schoolId}#${row.auditId}`,
      entityType: 'WATCH_LIST_AUDIT',
      gsi1sk: `AUDIT#WATCH#${row.changedAt}#${row.auditId}`,
    };
    await this.dynamoDBClient.transactWrite(client, [
      { Put: { TableName: table, ...put, Item: put.Item as Record<string, unknown> } },
      auditPut(table, audit as unknown as Parameters<typeof auditPut>[1]) as never,
    ]);
  }
}
