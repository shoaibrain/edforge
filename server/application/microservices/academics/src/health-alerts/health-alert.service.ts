import { ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { HealthAlertDto, HealthAlertListResponseDto, SetHealthAlertDto } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { requestedRoleContext } from '../common/role-context';
import { enrollmentRunsOn } from '../common/enrollment-runs';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { ResidentialKeys, type ResidencyRow } from '../residential/residential.service';
import { stayCovers } from '../residential/residential-roll-call.service';
import { TransportKeys } from '../transport/transport-rules';
import { TripEventKeys } from '../transport/trip-events-rules';
import type { TransportStandIn } from '../transport/bus-tracking.service';

const SCHOOL_WIDE_ROLES = ['Nurse', 'Principal', 'VicePrincipal'];
const LEFT = new Set(['inactive', 'graduated', 'transferred', 'withdrawn']);
const HISTORY_KEPT = 20;

interface CrewRow { driverStaffId?: string; aideStaffId?: string }
type RouteRow = CrewRow & { routeId: string; vehicleId?: string };
type VehicleRow = CrewRow & { vehicleId: string };

/** `'all'`, or the ids of the students the caller looks after; `unknown` when a teacher's own students cannot be told. */
type Audience = 'all' | { mine: Set<string>; unknown?: ConflictException | ServiceUnavailableException };

/**
 * The short health alert a school nurse writes on a student. It is read by the
 * staff who look after that student, and by the family. It carries nothing of
 * the health record; until the nurse has written one, the recorded allergies
 * stand in so that nothing a carer needs disappears.
 */
@Injectable()
export class HealthAlertService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
    private readonly dataScope: DataScopeService,
    private readonly wardens: ResidentialWardensService,
    private readonly audit: AcademicAuditService,
    private readonly identityRows: TenantMetadataReaderService,
  ) {}

  async list(schoolId: string, context: RequestContext, studentId?: string): Promise<HealthAlertListResponseDto> {
    const audience = await this.audience(schoolId, context);
    // An empty or partial list would read as "no allergies".
    if (audience !== 'all' && audience.unknown && !(studentId && audience.mine.has(studentId))) throw audience.unknown;
    if (audience !== 'all' && !audience.mine.size) return { items: [] };
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const wanted = studentId ? (audience === 'all' || audience.mine.has(studentId) ? [studentId] : []) : audience === 'all' ? undefined : [...audience.mine];
    const students = wanted
      ? await Promise.all(wanted.map((id) => this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(id))))
      : await this.schoolRows<Student>(client, schoolId, 'STUDENT', context);
    const here = await this.here(client, schoolId, students, wanted === undefined, context);
    const items = here
      .flatMap((s) => toAlert(s) ?? [])
      .sort((a, b) => a.studentName.localeCompare(b.studentName));
    return { items };
  }

  /**
   * The students of this school among those asked for: those whose main school
   * it is, and those enrolled here today from another main school. The alert
   * follows them; `audience` already limits who sees it.
   */
  private async here(client: DynamoDBDocumentClient, schoolId: string, asked: (Student | null | undefined)[], everyone: boolean, context: RequestContext): Promise<Student[]> {
    const known = asked.filter((s): s is Student => !!s && !s.mergedIntoStudentId);
    const main = known.filter((s) => s.primarySchoolId === schoolId && !LEFT.has(s.status));
    const rest = new Map(known.filter((s) => !main.includes(s)).map((s) => [s.studentId, s]));
    if (!everyone && !rest.size) return main;
    const enrolled = await this.enrolledToday(client, schoolId, context);
    const have = new Set(main.map((s) => s.studentId));
    const others = await Promise.all(
      [...enrolled]
        .filter((id) => !have.has(id) && (everyone || rest.has(id)))
        .map(async (id) => rest.get(id) ?? (await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(id)))),
    );
    return [...main, ...others.filter((s): s is Student => !!s && !s.mergedIntoStudentId)];
  }

  private async enrolledToday(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<Set<string>> {
    const [today, rows] = await Promise.all([this.today(context), this.schoolRows<Enrollment>(client, schoolId, 'ENROLLMENT', context)]);
    const ends = new Map<string, Promise<string | undefined>>();
    // An unreadable year keeps the alert: showing one too long is the safe side.
    const yearEnd = (e: Enrollment) => {
      const end = ends.get(e.academicYearId) ?? this.identityRows.getAcademicYearEndDate(context.tenantId, schoolId, e.academicYearId).catch(() => undefined);
      ends.set(e.academicYearId, end);
      return end;
    };
    const running = await Promise.all(rows.map(async (e) => ((await enrollmentRunsOn(e, today, yearEnd)) ? e.studentId : undefined)));
    return new Set(running.filter((id): id is string => !!id));
  }

  async set(studentId: string, dto: SetHealthAlertDto, context: RequestContext): Promise<{ items: HealthAlertDto[] }> {
    if (!(await academicFlagOn('acadHealthAlert', context.tenantId))) {
      throw new ConflictException({ code: 'HEALTH_ALERT_DISABLED', message: 'Writing health alerts is not turned on for this school', meta: { flag: 'acadHealthAlert' } });
    }
    const held = await this.held(dto.schoolId, context);
    const acting = requestedRoleContext();
    if (!held || held.readOnly || acting === 'Parent' || acting === 'Student' || !(held.roles ?? [held.role]).includes('Nurse')) {
      throw new ForbiddenException({ code: 'HEALTH_ALERT_NURSE_ONLY', message: 'Only the school nurse writes a health alert', meta: {} });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.primarySchoolId !== dto.schoolId || student.mergedIntoStudentId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found at this school', meta: { studentId } });
    }
    const seen = student.healthAlert?.text ? student.healthAlert.updatedAt : null;
    if (dto.expectedUpdatedAt !== undefined && dto.expectedUpdatedAt !== seen) throw changed(studentId);
    const updatedByName = await this.ownName(context);
    const next = { text: dto.alert, updatedAt: new Date().toISOString(), updatedBy: context.userId, ...(updatedByName && { updatedByName }) };
    const history = [...(student.healthAlertHistory ?? []), ...(student.healthAlert ? [student.healthAlert] : [])].slice(-HISTORY_KEPT);
    await this.audit.commit(client, context, [{
      Update: {
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
        UpdateExpression: 'SET healthAlert = :alert, healthAlertHistory = :history, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
        ConditionExpression: student.healthAlert ? 'healthAlert.updatedAt = :seen' : 'attribute_exists(entityKey) AND attribute_not_exists(healthAlert)',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: {
          ':alert': next, ':history': history, ':now': next.updatedAt, ':by': context.userId, ':zero': 0, ':inc': 1,
          ...(student.healthAlert && { ':seen': student.healthAlert.updatedAt }),
        },
      },
    }], [{
      schoolId: dto.schoolId,
      // Never the text: the audit log is read more widely than the alert.
      action: dto.alert ? 'STUDENT_HEALTH_ALERT_SET' : 'STUDENT_HEALTH_ALERT_REMOVED',
      target: { type: 'Student', id: studentId },
    }]).catch((error: unknown) => {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw changed(studentId);
      }
      throw error;
    });
    const item = toAlert({ ...student, healthAlert: next });
    return { items: item ? [item] : [] };
  }

  private held(schoolId: string, context: RequestContext) {
    const http = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    return this.identity.getUserRole(context.userId, schoolId, http as never, context.email, context.emailVerified);
  }

  private async audience(schoolId: string, context: RequestContext): Promise<Audience> {
    if (context.role === 'TenantAdmin') return 'all';
    const acting = requestedRoleContext();
    const held = await this.held(schoolId, context);
    if (!held || held.readOnly) return { mine: new Set() };
    if (acting === 'Parent' || acting === 'Student') {
      return { mine: new Set((await this.dataScope.resolveScope(context.userId, schoolId, context)).studentIds ?? []) };
    }
    const roles = held.roles ?? [held.role];
    if (roles.some((r) => SCHOOL_WIDE_ROLES.includes(r))) return 'all';
    const mine = new Set<string>();
    // Own children: a parent's main role can outrank a bus aide's.
    if (roles.some((r) => r === 'Parent' || r === 'Student')) {
      (await this.dataScope.resolveLinkedScope(context.userId, schoolId, context)).studentIds?.forEach((id) => mine.add(id));
    }
    if (roles.every((r) => r === 'Parent' || r === 'Student')) return { mine };
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const own = held.staffId ? { staffId: held.staffId, failed: false } : await this.identity.getOwnStaffId(context.userId, context);
    const staffId = own.staffId;
    if (staffId && roles.includes('Teacher')) {
      (await this.dataScope.resolveTeachingScope(staffId, schoolId, context)).studentIds?.forEach((id) => mine.add(id));
    }
    if (staffId) (await this.riders(client, schoolId, staffId, context)).forEach((id) => mine.add(id));
    (await this.boarders(client, schoolId, context)).forEach((id) => mine.add(id));
    return { mine, ...(!staffId && roles.includes('Teacher') && { unknown: noStaffRecord(own.failed) }) };
  }

  /** Students on a route this staff member drives or rides as aide, by the route, its vehicle or today's stand-in. */
  private async riders(client: DynamoDBDocumentClient, schoolId: string, staffId: string, context: RequestContext): Promise<string[]> {
    const [routes, vehicles, standIns, today] = await Promise.all([
      this.every<RouteRow>(client, TransportKeys.routePrefix(schoolId), context),
      this.every<VehicleRow>(client, TransportKeys.vehiclePrefix(schoolId), context),
      this.every<TransportStandIn>(client, TripEventKeys.standInPrefix(schoolId), context),
      this.today(context),
    ]);
    const standingIn = new Set(standIns.filter((s) => s.date === today && s.driverStaffId === staffId).map((s) => s.routeId));
    const vehicle = new Map(vehicles.map((v) => [v.vehicleId, v]));
    const onRun = routes.filter((r) => {
      const v = r.vehicleId ? vehicle.get(r.vehicleId) : undefined;
      return standingIn.has(r.routeId) || (r.driverStaffId ?? v?.driverStaffId) === staffId || (r.aideStaffId ?? v?.aideStaffId) === staffId;
    });
    const rows = await Promise.all(onRun.map((r) => this.every<{ studentId: string }>(client, TransportKeys.riderPrefix(schoolId, r.routeId), context)));
    return rows.flat().map((r) => r.studentId);
  }

  /** Students staying tonight in a residence the caller keeps as warden. */
  private async boarders(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<string[]> {
    const wardenOf = await this.wardens.wardenOf(context, schoolId);
    if (!wardenOf.size) return [];
    const today = await this.today(context);
    const stays = await this.every<ResidencyRow>(client, ResidentialKeys.residencyPrefix(schoolId), context);
    return stays.filter((s) => wardenOf.has(s.residenceId) && stayCovers(s, today)).map((s) => s.studentId);
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate((await this.identity.getTenantTimezone(context).catch(() => null)) ?? 'UTC');
  }

  private async ownName(context: RequestContext): Promise<string | undefined> {
    const { staffId } = await this.identity.getOwnStaffId(context.userId, context);
    const staff = staffId ? await this.identity.getStaffIfExists(staffId, context).catch(() => null) : null;
    return staff ? `${staff.firstName} ${staff.lastSurname}`.trim() : undefined;
  }

  private every<T>(client: DynamoDBDocumentClient, prefix: string, context: RequestContext): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  private schoolRows<T>(client: DynamoDBDocumentClient, schoolId: string, entityType: 'STUDENT' | 'ENROLLMENT', context: RequestContext): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.queryGSI<T>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `${entityType}#`, 'begins_with',
        'entityType = :entityType', { ':entityType': entityType }, undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }
}

function noStaffRecord(lookupFailed: boolean): ConflictException | ServiceUnavailableException {
  return lookupFailed
    ? new ServiceUnavailableException({ code: 'STAFF_LINK_UNAVAILABLE', message: 'Your staff record could not be read right now. Try again.' })
    : new ConflictException({ code: 'STAFF_LINK_MISSING', message: 'Your login is not linked to a staff record, so the health alerts of your students cannot be shown. Ask the school office to link it.' });
}

function changed(studentId: string): ConflictException {
  return new ConflictException({ code: 'HEALTH_ALERT_CHANGED', message: 'Someone else changed this alert; read it again', meta: { studentId } });
}

function toAlert(s: Student): HealthAlertDto | undefined {
  const written = s.healthAlert;
  const allergies = s.medicalInfo?.allergies?.filter(Boolean) ?? [];
  const alert = written ? written.text : allergies.length ? `Allergy: ${allergies.join(', ')}` : '';
  if (!alert) return undefined;
  return {
    studentId: s.studentId,
    studentName: `${s.firstName} ${s.lastName}`.trim(),
    alert,
    source: written ? 'nurse' : 'record',
    ...(written && { updatedAt: written.updatedAt }),
    ...(written?.updatedByName && { updatedByName: written.updatedByName }),
  };
}
