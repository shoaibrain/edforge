import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { PLAN_CHANGE_MAX_DAYS_AHEAD, type BusTripDirection, type CreatePlanChangeDto, type NotRidingEntryDto, type OtherCollectorEntryDto, type PlanChangeResponseDto } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { TransportKeys, failedAt } from './transport-rules';
import type { TransportAssignment } from './transport.service';
import type { LiveTrip } from './bus-tracking.service';
import { BusKeys } from './bus-tracking-rules';
import { CollectorsService } from '../collectors/collectors.service';
import { afternoonCutoff } from './transport-school-rules';
import {
  PlanKeys, addIsoDays, byDateThenDirection, notRidingEntries, planChangeId, planExpiry, tripStarted,
  type PlanAuthor, type PlanChange, type PlanRouteDay,
} from './plan-change-rules';
import { readingGuardians, userRecordBlocked } from '../common/record-access';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

const localHourMinute = (timeZone: string, at: Date) => new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);

async function studentChanges(
  dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, schoolId: string, studentId: string,
): Promise<PlanChange[]> {
  return queryEveryPage<PlanChange>(async (startKey, pageSize) => {
    const r = await dynamoDb.query<PlanChange>(client, tenantId, PlanKeys.changePrefix(schoolId, studentId), undefined, undefined, undefined, pageSize, startKey);
    return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
  }, 100);
}

async function routeDayRows(
  dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, schoolId: string, routeId: string, date: string,
): Promise<PlanRouteDay[]> {
  return queryEveryPage<PlanRouteDay>(async (startKey, pageSize) => {
    const r = await dynamoDb.query<PlanRouteDay>(client, tenantId, PlanKeys.routeDayPrefix(schoolId, routeId, date), undefined, undefined, undefined, pageSize, startKey);
    return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
  }, 500);
}

const LEADERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
const isNotRiding = (c: { kind?: PlanChange['kind'] }) => c.kind !== 'otherCollector';

/** The trips from `from` on that a child is not riding. */
export async function notRidingForStudent(
  dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, schoolId: string, studentId: string, from: string,
): Promise<NotRidingEntryDto[]> {
  const changes = await studentChanges(dynamoDb, client, tenantId, schoolId, studentId);
  return changes.filter(isNotRiding).flatMap((c) => notRidingEntries(c, from)).sort(byDateThenDirection);
}

/** One route's riders who are not riding on `date`, by student. */
export async function notRidingOnRoute(
  dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, schoolId: string, routeId: string, date: string,
): Promise<Map<string, NotRidingEntryDto[]>> {
  const rows = await routeDayRows(dynamoDb, client, tenantId, schoolId, routeId, date);
  const byStudent = new Map<string, NotRidingEntryDto[]>();
  for (const row of rows.filter(isNotRiding)) {
    const entries = row.directions.map((direction) => ({ changeId: row.changeId, direction, date: row.date, by: row.by }));
    byStudent.set(row.studentId, [...(byStudent.get(row.studentId) ?? []), ...entries].sort(byDateThenDirection));
  }
  return byStudent;
}

type CollectorReads = Pick<CollectorsService, 'listCollectorsForRiders'>;
type Named = { studentId: string; changeId: string; date: string; collectorId: string; by: PlanAuthor };

/**
 * Names each day's collector from the hand-over view as it stands now, so one
 * who was removed, withheld or barred since is not shown; none while
 * `acadCollectors` is off.
 */
async function named(collectors: CollectorReads, schoolId: string, wanted: Named[], context: RequestContext): Promise<Map<string, OtherCollectorEntryDto[]>> {
  const out = new Map<string, OtherCollectorEntryDto[]>();
  for (const date of [...new Set(wanted.map((w) => w.date))].sort()) {
    const day = wanted.filter((w) => w.date === date);
    const views = await collectors.listCollectorsForRiders(schoolId, day.map((w) => w.studentId), date, context);
    for (const w of day) {
      const person = views[w.studentId]?.items.find((i) => i.collectorId === w.collectorId);
      if (!person) continue;
      out.set(w.studentId, [...(out.get(w.studentId) ?? []), { changeId: w.changeId, date, collectorId: w.collectorId, name: person.name, relationship: person.relationship, by: w.by }]);
    }
  }
  return out;
}

/**
 * The students whose collector's name this caller may read: their unrestricted
 * guardians, the school's leaders and the transport office. The crew read it on
 * my-trips. Everyone else, and a check that fails, gets none.
 */
export async function collectorNameReaders(
  dataScope: DataScopeService, identityClient: IdentityClientService, dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient,
  schoolId: string, studentIds: string[], context: RequestContext,
): Promise<Set<string>> {
  const scope = await dataScope.resolveScope(context.userId, schoolId, context);
  const role = scope.role ?? context.role;
  if (role === 'Parent' && scope.type === 'student') {
    const mine = studentIds.filter((id) => scope.studentIds?.includes(id));
    const students = await Promise.all(mine.map((id) => dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(id))));
    return new Set(mine.filter((_, i) => students[i] && !userRecordBlocked(students[i], context.userId) && !students[i]!.guardians?.some((g) => g.userId === context.userId && g.contactRestricted)));
  }
  if (scope.type === 'school' && LEADERS.has(role)) return new Set(studentIds);
  const office = await identityClient.checkPermission(context.userId, 'transport', 'edit', schoolId, context).then((r) => r.allowed, () => false);
  return new Set(office ? studentIds : []);
}

/** The days from `from` on that someone else collects the child. */
export async function otherCollectorsForStudent(
  dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, collectors: CollectorReads, schoolId: string, studentId: string, from: string, context: RequestContext,
): Promise<OtherCollectorEntryDto[]> {
  const changes = await studentChanges(dynamoDb, client, context.tenantId, schoolId, studentId);
  const wanted = changes.filter((c) => !isNotRiding(c) && c.collectorId)
    .flatMap((c) => c.dates.filter((d) => d >= from).map((date) => ({ studentId, changeId: c.changeId, date, collectorId: c.collectorId!, by: c.by })));
  return (await named(collectors, schoolId, wanted, context)).get(studentId) ?? [];
}

/** One route's riders someone else collects on `date`, by student. */
export async function otherCollectorsOnRoute(
  dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, collectors: CollectorReads, schoolId: string, routeId: string, date: string, context: RequestContext,
): Promise<Map<string, OtherCollectorEntryDto[]>> {
  const rows = await routeDayRows(dynamoDb, client, context.tenantId, schoolId, routeId, date);
  const wanted = rows.filter((r) => !isNotRiding(r) && r.collectorId)
    .map((r) => ({ studentId: r.studentId, changeId: r.changeId, date: r.date, collectorId: r.collectorId!, by: r.by }));
  return named(collectors, schoolId, wanted, context);
}

/**
 * #2432 — a guardian, or the school's leaders, say a child is not riding some
 * trips. The crew sees who said it (name and relation), never a reason or a
 * contact detail. Behind `acadTransportPlanChanges` (and `acadTransport`).
 * A direction whose trip for today has started cannot be changed.
 */
@Injectable()
export class PlanChangesService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
    private readonly collectors: CollectorsService,
  ) {}

  async create(studentId: string, body: CreatePlanChangeDto, context: RequestContext): Promise<PlanChangeResponseDto> {
    const { schoolId } = body;
    const client = await this.open(context);
    const by = await this.author(client, schoolId, studentId, context);
    const timeZone = await this.timeZone(context);
    const now = new Date();
    const today = localIsoDate(timeZone, now);
    const last = addIsoDays(today, PLAN_CHANGE_MAX_DAYS_AHEAD);
    const outside = body.dates.filter((d) => d < today || d > last);
    if (outside.length) {
      throw new BadRequestException({ code: 'TRANSPORT_PLAN_DATES_OUT_OF_RANGE', message: `Dates run from today to ${PLAN_CHANGE_MAX_DAYS_AHEAD} days ahead`, meta: { today, dates: outside } });
    }

    const changeId = planChangeId(schoolId, studentId, context.userId, body.mutationId);
    const existing = await this.dynamoDb.getItem<PlanChange>(client, context.tenantId, PlanKeys.change(schoolId, studentId, changeId), true);
    if (existing) return toDto(existing);

    const assignment = await this.dynamoDb.getItem<TransportAssignment>(client, context.tenantId, TransportKeys.assignment(schoolId, studentId), true);
    if (!assignment) throw new ConflictException({ code: 'TRANSPORT_NOT_ASSIGNED', message: 'This student is not on a bus route', meta: { studentId } });
    const dates = [...body.dates].sort();
    const directions = [...body.directions].sort() as BusTripDirection[];
    if (dates.includes(today)) await this.refuseIfStarted(client, schoolId, assignment.routeId, today, directions, timeZone, now, context);
    // The school's cut-off binds families; the office can still record a late change.
    if (dates.includes(today) && directions.includes('from_school') && !LEADER_ROLES.has(by.relation)) {
      const cutoff = await afternoonCutoff(this.dynamoDb, client, context, schoolId);
      if (cutoff && localHourMinute(timeZone, now) >= cutoff) {
        throw new ConflictException({ code: 'TRANSPORT_PLAN_PAST_CUTOFF', message: 'Today’s trip home can no longer be changed here; call the school', meta: { cutoff } });
      }
    }

    const { kind, collectorId } = body;
    if (collectorId) {
      for (const date of dates) {
        const views = await this.collectors.listCollectorsForRiders(schoolId, [studentId], date, context);
        if (!views[studentId]?.items.some((i) => i.collectorId === collectorId)) {
          throw new ConflictException({ code: 'TRANSPORT_PLAN_COLLECTOR_NOT_ALLOWED', message: 'This person is not on the list of who can collect for that day', meta: { date } });
        }
      }
    }

    const ttl = planExpiry(dates);
    const row: PlanChange = {
      tenantId: context.tenantId, entityKey: PlanKeys.change(schoolId, studentId, changeId), entityType: 'TRANSPORT_PLAN',
      schoolId, studentId, routeId: assignment.routeId, changeId, kind, ...(collectorId && { collectorId }), directions, dates, by,
      createdBy: context.userId, createdAt: now.toISOString(), ttl,
    };
    const items: TransactItem[] = [
      { Put: { TableName: this.table(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ...dates.map((date): TransactItem => ({ Put: { TableName: this.table(), Item: {
        tenantId: context.tenantId, entityKey: PlanKeys.routeDay(schoolId, assignment.routeId, date, studentId, changeId), entityType: 'TRANSPORT_PLAN_ROUTE',
        schoolId, routeId: assignment.routeId, studentId, changeId, date, kind, ...(collectorId && { collectorId }), directions, by, ttl,
      } satisfies PlanRouteDay } })),
    ];
    let result: 'committed' | 'already-recorded';
    try {
      result = await this.audit.commit(client, context, items, [{
        schoolId, action: 'transport.plan_change_created', target: { type: 'transport_plan_change', id: changeId },
        after: { studentId, kind, ...(collectorId && { collectorId }), directions, dates }, mutationId: changeId,
      }]);
    } catch (error) {
      if (!failedAt(error, 0)) throw error;
      result = 'already-recorded';
    }
    if (result === 'committed') return toDto(row);
    const written = await this.dynamoDb.getItem<PlanChange>(client, context.tenantId, row.entityKey, true);
    if (!written) throw new ConflictException({ code: 'TRANSPORT_PLAN_CANCELLED', message: 'This change was made and then cancelled', meta: { changeId } });
    return toDto(written);
  }

  async cancel(schoolId: string, studentId: string, changeId: string, context: RequestContext): Promise<void> {
    const client = await this.open(context);
    await this.author(client, schoolId, studentId, context);
    const change = await this.dynamoDb.getItem<PlanChange>(client, context.tenantId, PlanKeys.change(schoolId, studentId, changeId), true);
    if (!change) throw new NotFoundException({ code: 'TRANSPORT_PLAN_NOT_FOUND', message: 'No such change for this student', meta: { changeId } });
    const timeZone = await this.timeZone(context);
    const now = new Date();
    const today = localIsoDate(timeZone, now);
    if (change.dates.includes(today)) await this.refuseIfStarted(client, schoolId, change.routeId, today, change.directions, timeZone, now, context);
    const items: TransactItem[] = [
      { Delete: { TableName: this.table(), Key: this.key(context, change.entityKey), ConditionExpression: 'attribute_exists(entityKey)' } },
      ...change.dates.map((date): TransactItem => ({ Delete: { TableName: this.table(), Key: this.key(context, PlanKeys.routeDay(schoolId, change.routeId, date, studentId, changeId)) } })),
    ];
    try {
      await this.audit.commit(client, context, items, [{
        schoolId, action: 'transport.plan_change_cancelled', target: { type: 'transport_plan_change', id: changeId },
        before: { studentId, kind: change.kind, directions: change.directions, dates: change.dates },
      }]);
    } catch (error) {
      if (failedAt(error, 0)) return;
      throw error;
    }
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private async open(context: RequestContext): Promise<DynamoDBDocumentClient> {
    const [transport, plans] = await Promise.all([academicFlagOn('acadTransport', context.tenantId), academicFlagOn('acadTransportPlanChanges', context.tenantId)]);
    if (!transport || !plans) {
      throw new NotFoundException({ code: 'TRANSPORT_PLAN_CHANGES_DISABLED', message: 'Bus plan changes are not turned on for this school', meta: { flag: 'acadTransportPlanChanges' } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  /**
   * Who may change a child's bus plan, and how the crew sees them: a guardian
   * of the child on the student record (their name and relationship), or a
   * school leader with the whole school in scope (their name and role).
   * A guardian the school marked `contactRestricted` may not.
   */
  private async author(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<PlanAuthor> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school', meta: { studentId } });
    }
    const role = scope.role ?? context.role;
    if (role === 'Parent') {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      const guardian = readingGuardians(student).find((g) => g.userId === context.userId);
      if (guardian && !guardian.contactRestricted) {
        return { name: `${guardian.firstName} ${guardian.lastName}`.trim(), relation: guardian.relationship };
      }
    } else if (role && LEADER_ROLES.has(role) && scope.type === 'school') {
      const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
      const held = await this.identityClient.getUserRole(context.userId, schoolId, httpContext as never, context.email, context.emailVerified);
      const staff = held?.staffId ? await this.identityClient.getStaffIfExists(held.staffId, context) : null;
      return { name: staff ? `${staff.firstName} ${staff.lastSurname}`.trim() : role, relation: role };
    }
    throw new ForbiddenException({ code: 'TRANSPORT_PLAN_NOT_ALLOWED', message: 'Only a guardian of the child or the school can change the bus plan', meta: {} });
  }

  private async refuseIfStarted(
    client: DynamoDBDocumentClient, schoolId: string, routeId: string, today: string, directions: BusTripDirection[], timeZone: string, now: Date, context: RequestContext,
  ): Promise<void> {
    const live = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    if (tripStarted(live, today, directions, (iso) => localIsoDate(timeZone, new Date(iso)), now)) {
      throw new ConflictException({ code: 'TRANSPORT_TRIP_STARTED', message: 'This trip has started; tell the driver or the school instead', meta: { date: today, direction: live?.direction } });
    }
  }

  private async timeZone(context: RequestContext): Promise<string> {
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    if (!timeZone) throw new ServiceUnavailableException({ code: 'TRANSPORT_TIMEZONE_UNAVAILABLE', message: 'The school\'s time zone could not be read; try again', meta: {} });
    return timeZone;
  }

  private key(context: RequestContext, entityKey: string) {
    return { tenantId: context.tenantId, entityKey };
  }

  private table(): string {
    return this.dynamoDb.getTableName();
  }
}

function toDto(c: PlanChange): PlanChangeResponseDto {
  return { changeId: c.changeId, studentId: c.studentId, routeId: c.routeId, kind: c.kind, ...(c.collectorId && { collectorId: c.collectorId }), directions: c.directions, dates: c.dates, by: c.by, createdAt: c.createdAt };
}
