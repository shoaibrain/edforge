/**
 * edforge-saas-frontend#1050 (#1735, #1736) — the school's setup problems for
 * an admin or principal to decide, each with the classrooms it touches:
 * `GET /academics/sections?schoolId=&view=attention[&academicYearId=][&date=]`.
 *
 * Checks: open classrooms whose staff includes someone not active; open
 * classrooms with no weekly periods; meetings in a class period that the
 * grade's bell does not time on a school day (they do not take place, see
 * `buildTimetablePeriods`); one person on two classrooms at the same time (the
 * save-time clash rule, `sameSlot`); a year with no closed day besides the
 * weekly days off; a class group's classroom with fewer students than the
 * group's largest; a blank or placeholder PAN or VAT on receipts; a grading
 * policy the school never saved; an exam within three weeks with no papers or
 * still a draft. These are the school's own choices: the list warns, it never
 * decides for the school.
 *
 * Request budget: one year read, one school-week read, the year's calendar,
 * the classrooms (every page), one batch get of their courses, the class
 * periods, the school's staff (every page), the branding, two grading-policy
 * gets, the year's exams and exam papers, one shift profile per weekday
 * checked, and the school's active students (#1892 readiness counts). A read
 * that fails names its check in `unchecked`; a failed readiness read leaves
 * that count null.
 */
import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import type {
  AttentionItemDto,
  AttentionReadinessDto,
  AttentionKind,
  AttentionSectionDto,
  SchoolCalendarDay,
  SectionAttentionQueryDto,
  SectionAttentionResponseDto,
} from '@aibrains/shared-types';
import { READINESS_NAMED_LIMIT, sectionMeetings, type StaffRole } from '@aibrains/shared-types';
import { decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService, type ShiftDay } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { Course, CourseSection } from '../common/entities/course.entity';
import type { Exam } from '../common/entities/exam.entity';
import type { ExamCourse } from '../common/entities/exam-course.entity';
import { defaultSelectionKey, type GradingPolicyEntity } from '../common/entities/grading-policy.entity';
import { comparePoliciesByName, seedPolicyId } from '../grades/grading-policy.service';
import { meetingsOn } from '../common/school-calendar';
import { SectionRulesService, periodTimes, sameSlot, type PeriodTimes } from './section-rules.service';
import { bellFor } from './section-timetable.service';
import { currentStaff } from './section-staff';

export interface StaffFacts {
  name: string | null;
  employmentStatus: string;
  /** The role at this school (the school assignment's, else the staff record's). */
  role?: string;
}

export interface AttentionInputs {
  /** The year's live classrooms. */
  sections: readonly CourseSection[];
  gradesBySection: ReadonlyMap<string, readonly string[]>;
  schoolWeek: readonly number[];
  /** Undefined when the staff read failed. */
  staff?: ReadonlyMap<string, StaffFacts>;
  /** The school days checked, one per weekday, with their shift profile; undefined when the bells could not be read. */
  days?: ReadonlyArray<{ date: string; day: ShiftDay | null }>;
  times: PeriodTimes;
  periodNames: ReadonlyMap<string, string>;
  /** The year's days; undefined when the calendar could not be read. */
  yearDays?: readonly SchoolCalendarDay[];
  academicYearId: string;
  /** The school's PAN and VAT as receipts print them; undefined when the branding read failed. */
  taxIds?: { panNumber?: string; vatNumber?: string } | null;
  /** The grading policy in use: the untouched seed, none saved, or one the school saved; undefined when unread. */
  grading?: { state: 'seed' | 'none' | 'saved'; policyId: string | null; policyName: string | null; passMark: number | null };
  /** The year's exams with their paper counts; undefined when unread. */
  exams?: ReadonlyArray<{ examId: string; examName: string; startDate: string; endDate: string; status: string; papers: number }>;
  /** The school's today. */
  today?: string;
}

const label = (s: CourseSection) => s.sectionName?.trim() || [s.sectionNumber, s.courseName].filter(Boolean).join(' ');

const isOpen = (s: CourseSection) => s.isActive !== false && s.status !== 'closed';

const byName = (a: AttentionSectionDto, b: AttentionSectionDto) => a.name.localeCompare(b.name, undefined, { numeric: true });

function refOf(s: CourseSection, grades: ReadonlyMap<string, readonly string[]>, enrolled?: number): AttentionSectionDto {
  return { sectionId: s.sectionId, name: label(s), gradeLevels: [...(grades.get(s.sectionId) ?? [])], ...(enrolled !== undefined && { enrolled }) };
}

/** Someone on a classroom's staff whom the school's staff list does not have: archived, or from another school. */
const NOT_ON_STAFF: StaffFacts = { name: null, employmentStatus: 'not_on_staff' };

export function inactiveTeacherItems(input: AttentionInputs): AttentionItemDto[] {
  const { staff } = input;
  if (!staff) return [];
  const held = new Map<string, CourseSection[]>();
  for (const s of input.sections.filter(isOpen)) {
    for (const id of new Set(currentStaff(s).map((m) => m.staffId))) {
      const facts = staff.get(id) ?? NOT_ON_STAFF;
      if (facts.employmentStatus === 'active') continue;
      held.set(id, [...(held.get(id) ?? []), s]);
    }
  }
  return [...held].map(([staffId, sections]) => {
    const facts = staff.get(staffId) ?? NOT_ON_STAFF;
    const named = sections.find((s) => s.primaryTeacherId === staffId && s.primaryTeacherName)?.primaryTeacherName ?? null;
    return {
      kind: 'inactive_teacher' as const,
      severity: facts === NOT_ON_STAFF || facts.employmentStatus === 'on_leave' ? ('check' as const) : ('blocker' as const),
      staffId,
      staffName: facts.name ?? named,
      employmentStatus: facts.employmentStatus,
      sections: sections.map((s) => refOf(s, input.gradesBySection)).sort(byName),
    };
  });
}

export function noTeacherItems(input: AttentionInputs): AttentionItemDto[] {
  const open = input.sections.filter((s) => isOpen(s) && !currentStaff(s).some((m) => m.classroomPosition === 'TeacherOfRecord'));
  return open.length ? [{ kind: 'no_teacher', severity: 'check', sections: open.map((s) => refOf(s, input.gradesBySection)).sort(byName) }] : [];
}

export function noMeetingItems(input: AttentionInputs): AttentionItemDto[] {
  const bare = input.sections.filter((s) => isOpen(s) && sectionMeetings(s, input.schoolWeek).length === 0);
  return bare.length ? [{ kind: 'no_meetings', severity: 'blocker', sections: bare.map((s) => refOf(s, input.gradesBySection)).sort(byName) }] : [];
}

export function untimedPeriodItems(input: AttentionInputs): AttentionItemDto[] {
  const found = new Map<string, { bellScheduleId: string | null; bellName: string | null; classPeriodId: string; weekdays: Set<number>; sections: Map<string, CourseSection> }>();
  for (const { date, day } of input.days ?? []) {
    if (day?.isInstructionalDay === false) continue;
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    for (const s of input.sections.filter(isOpen)) {
      const bell = bellFor(day, input.gradesBySection.get(s.sectionId) ?? []);
      const timed = new Set((bell?.periods ?? []).map((p) => p.classPeriodId).filter((id): id is string => !!id));
      if (timed.size === 0) continue;
      for (const m of meetingsOn(s, date, input.schoolWeek, day?.isInstructionalDay) ?? []) {
        if (m.dayOfWeek !== weekday || timed.has(m.classPeriodId)) continue;
        const key = `${bell?.bellScheduleId ?? ''}|${m.classPeriodId}`;
        let row = found.get(key);
        if (!row) found.set(key, (row = { bellScheduleId: bell?.bellScheduleId ?? null, bellName: bell?.name ?? null, classPeriodId: m.classPeriodId, weekdays: new Set(), sections: new Map() }));
        row.weekdays.add(weekday);
        row.sections.set(s.sectionId, s);
      }
    }
  }
  return [...found.values()].map((r) => ({
    kind: 'untimed_period' as const,
    severity: 'blocker' as const,
    classPeriodId: r.classPeriodId,
    periodName: input.periodNames.get(r.classPeriodId) ?? null,
    bellScheduleId: r.bellScheduleId,
    bellName: r.bellName,
    weekdays: [...r.weekdays].sort(),
    sections: [...r.sections.values()].map((s) => refOf(s, input.gradesBySection)).sort(byName),
  }));
}

/** Classrooms of different terms of the same year never meet at the same time. */
const overlapInYear = (a: CourseSection, b: CourseSection) => !(a.termId && b.termId && a.termId !== b.termId);

export function teacherClashItems(input: AttentionInputs): AttentionItemDto[] {
  const open = input.sections.filter(isOpen);
  const cells = new Map<string, Array<{ s: CourseSection; m: ReturnType<typeof sectionMeetings>[number] }>>();
  for (const s of open) {
    const meetings = sectionMeetings(s, input.schoolWeek);
    for (const staffId of new Set(currentStaff(s).map((m) => m.staffId))) {
      const list = cells.get(staffId) ?? [];
      for (const m of meetings) list.push({ s, m });
      cells.set(staffId, list);
    }
  }
  const found = new Map<string, { staffId: string; a: CourseSection; b: CourseSection; classPeriodId: string; weekdays: Set<number> }>();
  for (const [staffId, list] of cells) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const x = list[i];
        const y = list[j];
        if (x.s.sectionId === y.s.sectionId || !overlapInYear(x.s, y.s) || !sameSlot(x.m, y.m, input.times)) continue;
        const [a, b] = x.s.sectionId < y.s.sectionId ? [x, y] : [y, x];
        const key = `${staffId}|${a.s.sectionId}|${b.s.sectionId}`;
        let row = found.get(key);
        if (!row) found.set(key, (row = { staffId, a: a.s, b: b.s, classPeriodId: a.m.classPeriodId, weekdays: new Set() }));
        row.weekdays.add(x.m.dayOfWeek);
      }
    }
  }
  const nameOf = (staffId: string, ...sections: CourseSection[]) =>
    input.staff?.get(staffId)?.name ?? sections.find((s) => s.primaryTeacherId === staffId && s.primaryTeacherName)?.primaryTeacherName ?? null;
  const leads = (staffId: string, s: CourseSection) => currentStaff(s).some((m) => m.staffId === staffId && m.classroomPosition === 'TeacherOfRecord');
  return [...found.values()].map((r) => ({
    kind: 'teacher_clash' as const,
    // A co-teacher or support teacher in either classroom may be the school's own arrangement: the admin checks it.
    severity: leads(r.staffId, r.a) && leads(r.staffId, r.b) ? ('blocker' as const) : ('check' as const),
    staffId: r.staffId,
    staffName: nameOf(r.staffId, r.a, r.b),
    periodName: input.periodNames.get(r.classPeriodId) ?? null,
    weekdays: [...r.weekdays].sort(),
    sections: [r.a, r.b].map((s) => refOf(s, input.gradesBySection)),
  }));
}

export function noDaysOffItems(input: AttentionInputs): AttentionItemDto[] {
  if (!input.yearDays?.length) return [];
  const closed = input.yearDays.some((d) => !d.isInstructionalDay && input.schoolWeek.includes(d.weekday));
  return closed ? [] : [{ kind: 'no_days_off', severity: 'check', academicYearId: input.academicYearId, sections: [] }];
}

const groupKey = (s: CourseSection, grades: readonly string[]) =>
  `${[...grades].sort().join(',')}|${(s.sectionNumber ?? '').trim().toLowerCase()}`;

export function smallRosterItems(input: AttentionInputs): AttentionItemDto[] {
  const groups = new Map<string, CourseSection[]>();
  for (const s of input.sections.filter(isOpen)) {
    const grades = input.gradesBySection.get(s.sectionId) ?? [];
    if (grades.length === 0 || !s.sectionNumber?.trim()) continue;
    const key = groupKey(s, grades);
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  const items: AttentionItemDto[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const size = Math.max(...group.map((s) => s.currentEnrollment ?? 0));
    const short = group.filter((s) => (s.currentEnrollment ?? 0) < size);
    if (size === 0 || short.length === 0) continue;
    items.push({
      kind: 'small_roster',
      severity: 'check',
      sectionNumber: group[0].sectionNumber.trim(),
      groupSize: size,
      sections: short.map((s) => refOf(s, input.gradesBySection, s.currentEnrollment ?? 0)).sort(byName),
    });
  }
  return items;
}

/** A filler value: all one digit (000000000), or no digit at all (N/A, TBD, xxx). */
export function taxIdState(value: string | undefined): 'missing' | 'placeholder' | 'ok' {
  const v = (value ?? '').replace(/[\s-]/g, '');
  if (!v) return 'missing';
  if (/^(\d)\1*$/.test(v) || !/\d/.test(v)) return 'placeholder';
  return 'ok';
}

export function taxIdItems(input: AttentionInputs): AttentionItemDto[] {
  if (!input.taxIds) return [];
  const pan = taxIdState(input.taxIds.panNumber);
  const vat = taxIdState(input.taxIds.vatNumber);
  // VAT registration is optional; only a placeholder VAT is wrong.
  return pan !== 'ok' || vat === 'placeholder' ? [{ kind: 'tax_ids', severity: 'blocker', pan, vat, sections: [] }] : [];
}

export function gradingItems(input: AttentionInputs): AttentionItemDto[] {
  const g = input.grading;
  if (!g || g.state === 'saved') return [];
  return [{ kind: 'grading_unconfirmed', severity: 'check', policyId: g.policyId, policyName: g.policyName, passMark: g.passMark, sections: [] }];
}

/** Exams that start within this many days are checked. */
export const EXAM_HORIZON_DAYS = 21;

export function examItems(input: AttentionInputs): AttentionItemDto[] {
  if (!input.exams || !input.today) return [];
  const horizon = addDays(input.today, EXAM_HORIZON_DAYS);
  return input.exams
    .filter((e) => (e.status === 'draft' || e.status === 'scheduled') && e.endDate >= input.today! && e.startDate <= horizon)
    .filter((e) => e.papers === 0 || e.status === 'draft')
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .map((e) => ({
      kind: 'exam_not_ready' as const,
      severity: e.papers === 0 ? ('blocker' as const) : ('check' as const),
      examId: e.examId,
      examName: e.examName,
      startDate: e.startDate,
      papers: e.papers,
      status: e.status,
      sections: [],
    }));
}

const ORDER: Record<AttentionKind, number> = {
  inactive_teacher: 0,
  no_teacher: 1,
  untimed_period: 1,
  teacher_clash: 2,
  no_meetings: 3,
  exam_not_ready: 4,
  tax_ids: 5,
  no_days_off: 6,
  grading_unconfirmed: 7,
  small_roster: 8,
};

export function findAttention(input: AttentionInputs): AttentionItemDto[] {
  return [
    ...inactiveTeacherItems(input),
    ...untimedPeriodItems(input),
    ...noTeacherItems(input),
    ...teacherClashItems(input),
    ...noMeetingItems(input),
    ...noDaysOffItems(input),
    ...smallRosterItems(input),
    ...taxIdItems(input),
    ...gradingItems(input),
    ...examItems(input),
  ].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}

/**
 * #1892 — teachers on no classroom: active staff whose role at the school is
 * Teacher and who are on no open classroom of the year (current staff, any
 * position). Named up to READINESS_NAMED_LIMIT, by name.
 */
/** Identity's staff role value (lower case, as `staffRoleSchema` stores it). */
const TEACHER_ROLE: StaffRole = 'teacher';

export function teachersWithoutClasses(
  sections: readonly CourseSection[],
  staff: ReadonlyMap<string, StaffFacts>,
): NonNullable<AttentionReadinessDto['teachersWithoutClasses']> {
  const onClasses = new Set(sections.filter(isOpen).flatMap((s) => currentStaff(s).map((a) => a.staffId)));
  const idle = [...staff]
    .filter(([id, f]) => f.role === TEACHER_ROLE && f.employmentStatus === 'active' && !onClasses.has(id))
    .map(([staffId, f]) => ({ staffId, name: f.name }))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.staffId.localeCompare(b.staffId));
  return { count: idle.length, staff: idle.slice(0, READINESS_NAMED_LIMIT) };
}

/** #1892 — active, non-test students with no guardian on their record. */
export function studentsWithoutGuardian(students: readonly Pick<Student, 'status' | 'isTestRecord' | 'guardians' | 'mergedIntoStudentId'>[]): number {
  return students.filter((s) => s.status === 'active' && !s.isTestRecord && !s.mergedIntoStudentId && !(s.guardians ?? []).length).length;
}

/** The next school day of each school weekday from `from`, within the year (at most two weeks ahead). */
export function datesToCheck(yearDays: readonly SchoolCalendarDay[], from: string, schoolWeek: readonly number[]): string[] {
  const picked = new Map<number, string>();
  const last = addDays(from, 13);
  for (const d of yearDays) {
    if (d.date < from || d.date > last || !d.isInstructionalDay || !schoolWeek.includes(d.weekday) || picked.has(d.weekday)) continue;
    picked.set(d.weekday, d.date);
  }
  return [...picked.values()].sort();
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const STAFF_PAGE = 100;
const STAFF_PAGES = 20;

@Injectable()
export class SectionAttentionService {
  private readonly logger = new Logger(SectionAttentionService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly sectionRules: SectionRulesService,
    private readonly schoolCalendar: SchoolCalendarService,
  ) {}

  async attention(query: SectionAttentionQueryDto, context: RequestContext): Promise<SectionAttentionResponseDto> {
    const { schoolId } = query;
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'ATTENTION_SCOPE', message: "The school's setup problems need a school-wide role." });
    }
    const year = await this.schoolCalendar.academicYear(schoolId, query.academicYearId, context);
    const from = query.date ?? localIsoDate(await this.identityClient.getTenantTimezone(context));
    if (from > year.endDate) {
      throw new BadRequestException({ code: 'ATTENTION_DATE_OUTSIDE_YEAR', message: 'The date is after the end of the year.', meta: { fields: ['date'] } });
    }
    const unchecked = new Set<AttentionKind>();
    const warn = (what: string, kinds: AttentionKind[]) => (error: unknown) => {
      this.logger.warn(`attention: ${what} unavailable (${error instanceof Error ? error.message : String(error)})`);
      kinds.forEach((k) => unchecked.add(k));
      return undefined;
    };

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const schoolWeek = await this.schoolCalendar.schoolWeek(schoolId, context.tenantId, context);
    const [sections, yearDays, periods, staff, taxIds, grading, exams, students] = await Promise.all([
      this.sectionRules.yearSections(client, context, schoolId, year.yearId),
      this.schoolCalendar
        .days(schoolId, year.yearId, year.startDate, year.endDate, { system: 'gregorian', schoolWeek, year }, context)
        .catch(warn('calendar', ['no_days_off', 'untimed_period'])),
      this.identityClient.listClassPeriods(schoolId, context).catch(warn('class periods', ['teacher_clash'])),
      this.schoolStaff(schoolId, context).catch(warn('staff', ['inactive_teacher'])),
      this.identityClient.getBranding(schoolId, context).then((b) => (b.branding ?? {}) as { panNumber?: string; vatNumber?: string }).catch(warn('branding', ['tax_ids'])),
      this.grading(client, context, schoolId).catch(warn('grading policy', ['grading_unconfirmed'])),
      this.exams(client, context, schoolId, year.yearId).catch(warn('exams', ['exam_not_ready'])),
      this.activeStudents(client, context, schoolId).catch(warn('students', [])),
    ]);
    const live = sections.filter((s) => !!s.courseId && s.isActive !== false);
    const start = from < year.startDate ? year.startDate : from;
    const dates = yearDays ? datesToCheck(yearDays, start, schoolWeek) : [];
    const [gradesBySection, days] = await Promise.all([
      this.courseGrades(client, context, schoolId, live),
      yearDays
        ? Promise.all(dates.map(async (date) => ({ date, day: await this.identityClient.getShiftDay(schoolId, date, context) }))).catch(warn('bells', ['untimed_period']))
        : Promise.resolve(undefined),
    ]);

    const items = findAttention({
      sections: live,
      gradesBySection,
      schoolWeek,
      staff,
      days,
      times: periods ? periodTimes(periods) : new Map(),
      periodNames: new Map((periods ?? []).map((p) => [p.periodId, p.classPeriodName])),
      yearDays,
      academicYearId: year.yearId,
      taxIds,
      grading,
      exams,
      today: from,
    });
    const readiness: AttentionReadinessDto = {
      studentsWithoutGuardian: students === undefined ? null : studentsWithoutGuardian(students),
      teachersWithoutClasses: staff === undefined ? null : teachersWithoutClasses(sections.filter((s) => s.isActive !== false), staff),
    };
    this.logger.log(`attention: sections=${live.length} items=${items.length} days=${dates.length} unchecked=${[...unchecked].join(',') || 'none'}`);
    return { schoolId, academicYearId: year.yearId, checkedDates: days ? dates : [], items, unchecked: [...unchecked], readiness };
  }

  private async schoolStaff(schoolId: string, context: RequestContext): Promise<Map<string, StaffFacts>> {
    const out = new Map<string, StaffFacts>();
    let cursor: string | undefined;
    for (let page = 0; page < STAFF_PAGES; page++) {
      const res = await this.identityClient.getSchoolStaff(schoolId, context, { limit: STAFF_PAGE, ...(cursor && { cursor }) });
      for (const s of res.items ?? []) {
        const name = [s.firstName, s.lastSurname].filter(Boolean).join(' ').trim();
        const role = s.schoolAssignments?.find((a) => a.schoolId === schoolId)?.role ?? s.role;
        out.set(s.staffId, { name: name || null, employmentStatus: s.employmentStatus ?? 'active', ...(role && { role }) });
      }
      cursor = res.hasMore ? res.lastEvaluatedKey : undefined;
      if (!cursor) return out;
    }
    throw new Error('staff list longer than the read budget');
  }

  /** #1892 — the school's active students (GSI1 school roster), only the fields the count needs. */
  private async activeStudents(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
  ): Promise<Student[]> {
    return queryEveryPage<Student>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'STUDENT#', 'begins_with',
        'entityType = :entityType AND #status = :active', { ':entityType': 'STUDENT', ':active': 'active' }, { '#status': 'status' },
        pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 1000);
  }

  /** The default policy in use: the selected one, else the seed row; `none` when the school never saved one. */
  private async grading(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
  ): Promise<NonNullable<AttentionInputs['grading']>> {
    const selection = await this.dynamoDBClient.getItem<{ policyId: string }>(client, context.tenantId, defaultSelectionKey(schoolId), true);
    const seedId = seedPolicyId(schoolId);
    // A school from before default selections keeps its default as an isDefault policy.
    const legacy = selection ? undefined : (await queryEveryPage<GradingPolicyEntity>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.query<GradingPolicyEntity>(
        client, context.tenantId, `GRADEPOLICY#${schoolId}#`, 'isActive = :true AND isDefault = :true', { ':true': true }, undefined, limit, startKey, true,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    })).sort(comparePoliciesByName)[0];
    const policy = legacy ?? await this.dynamoDBClient.getItem<GradingPolicyEntity>(
      client, context.tenantId, EntityKeyBuilder.gradingPolicy(schoolId, selection?.policyId ?? seedId), true,
    );
    if (!policy || policy.isActive === false) {
      return selection ? { state: 'saved', policyId: null, policyName: null, passMark: null } : { state: 'none', policyId: null, policyName: null, passMark: null };
    }
    const untouched = policy.policyId === seedId && (policy.version ?? 1) <= 1 && policy.updatedAt === policy.createdAt;
    return { state: untouched ? 'seed' : 'saved', policyId: policy.policyId, policyName: policy.policyName, passMark: policy.minimumPassingGrade ?? null };
  }

  /** The year's live exams, each with its number of papers. */
  private async exams(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
  ): Promise<NonNullable<AttentionInputs['exams']>> {
    const pk = `tenant#${context.tenantId}#school#${schoolId}`;
    const read = <T>(prefix: string) =>
      queryEveryPage<T>(async (startKey, limit) => {
        const r = await this.dynamoDBClient.queryGSI<T>(client, 'GSI1', pk, prefix, 'begins_with', undefined, undefined, undefined, limit, true, startKey);
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      });
    const exams = (await read<Exam>(`exam#${academicYearId}#`)).filter((e) => e.entityType === 'EXAM' && e.isActive !== false);
    if (exams.length === 0) return [];
    const papers = new Map(await Promise.all(exams.map(async (e) => {
      const courses = await read<ExamCourse>(`exam-course#${e.examId}#`);
      return [e.examId, courses.filter((c) => c.entityType === 'EXAM_COURSE').length] as const;
    })));
    return exams.map((e) => ({ examId: e.examId, examName: e.examName, startDate: e.startDate, endDate: e.endDate, status: e.status, papers: papers.get(e.examId) ?? 0 }));
  }

  /** One batch get of the classrooms' courses; a classroom whose course cannot be read has no grades. */
  private async courseGrades(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    sections: readonly CourseSection[],
  ): Promise<Map<string, readonly string[]>> {
    const courseIds = [...new Set(sections.map((s) => s.courseId).filter((id): id is string => !!id))];
    const out = new Map<string, readonly string[]>();
    if (courseIds.length === 0) return out;
    try {
      const courses = await this.dynamoDBClient.batchGetItems<Course>(
        client,
        courseIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.course(schoolId, id) })),
      );
      const grades = new Map(courses.map((c) => [c.courseId, c.gradeLevels ?? []]));
      for (const s of sections) out.set(s.sectionId, grades.get(s.courseId!) ?? []);
    } catch (error) {
      this.logger.warn(`attention: course grades unavailable (${error instanceof Error ? error.message : String(error)})`);
    }
    return out;
  }
}
