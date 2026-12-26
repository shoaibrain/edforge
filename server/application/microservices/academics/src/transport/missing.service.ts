import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { academicFlagOn, localIsoDate, asked } from '@app/common-utils';
import type { CloseMissingDto, MissingCaseResponseDto, RaiseMissingDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities/base.entity';
import { TransportKeys, failedAt } from './transport-rules';
import { BusKeys } from './bus-tracking-rules';
import { TripEventKeys } from './trip-events-rules';
import type { LiveTrip, Ride, TransportStandIn } from './bus-tracking.service';
import type { TransportRoute, TransportVehicle } from './transport.service';
import { MissingKeys, missingClosedItem, missingResponse, missingStepItems, type MissingCaseRow } from './missing-ladder';

/** A case is about a child missing now, not about an old trip. */
const RAISE_WITHIN_MS = 24 * 3_600_000;

const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

/**
 * #2434 — the office raises and closes a Missing case for a child who got on a
 * bus and is not accounted for; leaders read it. A child who never boarded is
 * not missing from the school's care.
 */
@Injectable()
export class MissingService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScope: DataScopeService,
  ) {}

  async raise(body: RaiseMissingDto, context: RequestContext): Promise<MissingCaseResponseDto> {
    const client = await this.open(context);
    const { schoolId, studentId, tripId } = body;
    await this.assertOffice(schoolId, context);
    const ride = await this.dynamoDb.getItem<Ride>(client, context.tenantId, BusKeys.ride(schoolId, tripId, studentId), true);
    if (!ride?.boardedAt) {
      throw new BadRequestException({ code: 'TRANSPORT_MISSING_NOT_ABOARD', message: 'This student is not recorded as having boarded this trip' });
    }
    if (Date.now() - Date.parse(ride.boardedAt) > RAISE_WITHIN_MS) {
      throw new BadRequestException({ code: 'TRANSPORT_MISSING_TRIP_TOO_OLD', message: 'A case can be raised for a trip of the last 24 hours' });
    }
    const raisedAt = new Date().toISOString();
    const caseId = randomUUID();
    const row: MissingCaseRow = {
      tenantId: context.tenantId, entityKey: MissingKeys.one(schoolId, caseId), entityType: 'TRANSPORT_MISSING',
      schoolId, caseId, studentId, tripId, routeId: ride.routeId, status: 'open', raisedAt, raisedBy: context.userId, updatedAt: raisedAt,
      crewStaffIds: await this.crew(client, schoolId, ride, context), ...(body.note && { note: body.note }),
    };
    const outbox = new AcademicsOutbox(this.dynamoDb);
    const steps = missingStepItems(context.tenantId, row);
    try {
      await this.audit.commit(client, context, [
        { Put: {
          TableName: this.table(),
          Item: { tenantId: context.tenantId, entityKey: MissingKeys.open(schoolId, studentId), entityType: 'TRANSPORT_MISSING_OPEN', openCaseId: caseId },
          ConditionExpression: 'attribute_not_exists(entityKey) OR openCaseId = :none', ExpressionAttributeValues: { ':none': '' },
        } },
        { Put: { TableName: this.table(), Item: row } },
        ...steps.map((item) => outbox.transactPut(item)),
      ], [{ schoolId, action: 'TRANSPORT_MISSING_RAISED', target: { type: 'student', id: studentId }, after: { caseId, tripId } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'TRANSPORT_MISSING_ALREADY_OPEN', message: 'A case is already open for this student' });
      throw error;
    }
    // The crew's step is due now; the later ones wait for the sweep.
    await outbox.dispatch(steps[0]);
    return missingResponse(row);
  }

  async close(caseId: string, body: CloseMissingDto, context: RequestContext): Promise<MissingCaseResponseDto> {
    const client = await this.open(context);
    const { schoolId } = body;
    await this.assertOffice(schoolId, context);
    const row = await this.dynamoDb.getItem<MissingCaseRow>(client, context.tenantId, MissingKeys.one(schoolId, caseId), true);
    if (!row) throw new NotFoundException({ code: 'TRANSPORT_MISSING_NOT_FOUND', message: 'No such case at this school' });
    if (row.status !== 'open') throw new ConflictException({ code: 'TRANSPORT_MISSING_CLOSED', message: 'This case is already closed' });
    const at = new Date().toISOString();
    const next: MissingCaseRow = { ...row, status: 'closed', outcome: body.outcome, closedAt: at, closedBy: context.userId, updatedAt: at, ...(body.note && { closeNote: body.note }) };
    const outbox = new AcademicsOutbox(this.dynamoDb);
    const word = missingClosedItem(context.tenantId, { schoolId, caseId });
    try {
      await this.audit.commit(client, context, [
        { Put: {
          TableName: this.table(), Item: next,
          // An alert stamped since the read must be in the row, so its recipient hears the close.
          ConditionExpression: '#s = :open AND updatedAt = :read', ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':open': 'open', ':read': row.updatedAt },
        } },
        { Update: {
          TableName: this.table(), Key: { tenantId: context.tenantId, entityKey: MissingKeys.open(schoolId, row.studentId) },
          UpdateExpression: 'SET openCaseId = :none', ExpressionAttributeValues: { ':none': '' },
        } },
        outbox.transactPut(word),
      ], [{ schoolId, action: 'TRANSPORT_MISSING_CLOSED', target: { type: 'student', id: row.studentId }, after: { caseId, outcome: body.outcome } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'TRANSPORT_MISSING_CHANGED', message: 'The case changed while you were closing it. Read it again' });
      throw error;
    }
    await outbox.dispatch(word);
    return missingResponse(next);
  }

  async list(schoolId: string, status: 'open' | 'closed', context: RequestContext): Promise<{ items: MissingCaseResponseDto[] }> {
    const client = await this.open(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(scope.type === 'school' && scope.role && LEADER_ROLES.has(scope.role)) && !(await this.isOffice(schoolId, context))) {
      throw new ForbiddenException({ code: 'TRANSPORT_MISSING_NOT_ALLOWED', message: 'Missing cases are for school leaders and the transport office' });
    }
    const rows: MissingCaseRow[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDb.query<MissingCaseRow>(client, context.tenantId, MissingKeys.prefix(schoolId), undefined, undefined, undefined, 200,
        cursor ? JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) : undefined);
      rows.push(...page.items);
      cursor = page.lastEvaluatedKey;
    } while (cursor);
    return { items: rows.filter((r) => r.status === status).sort((a, b) => b.raisedAt.localeCompare(a.raisedAt)).map(missingResponse) };
  }

  private async assertOffice(schoolId: string, context: RequestContext): Promise<void> {
    if (!(await this.isOffice(schoolId, context))) {
      throw new ForbiddenException({ code: 'TRANSPORT_MISSING_NOT_ALLOWED', message: 'Only the school admin or the transport lead can raise or close a Missing case' });
    }
  }

  /** `transport:manage`, or `transport:edit` held by the school's office staff. */
  private async isOffice(schoolId: string, context: RequestContext): Promise<boolean> {
    const can = async (action: string) => (asked(await this.identityClient.checkPermission(context.userId, 'transport', action, schoolId, context))).allowed;
    if (await can('manage')) return true;
    const own = await this.identityClient.getOwnStaffId(context.userId, context);
    if (!own.staffId) return false;
    const staff = await this.identityClient.getStaffIfExists(own.staffId, context);
    const role = staff?.schoolAssignments?.find((a) => a.schoolId === schoolId)?.role ?? (staff?.primarySchoolId === schoolId ? staff.role : undefined);
    return role === 'admin_staff' && (await can('edit'));
  }

  /** Who was on the bus: the trip's own driver or that day's stand-in, not only the route's usual crew. */
  private async crew(client: DynamoDBDocumentClient, schoolId: string, ride: Ride, context: RequestContext): Promise<string[]> {
    const { routeId, tripId, direction, boardedAt } = ride;
    const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, routeId), true);
    if (!route) return [];
    const date = localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null), new Date(boardedAt!));
    const [live, standIn] = await Promise.all([
      this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true),
      this.dynamoDb.getItem<TransportStandIn>(client, context.tenantId, TripEventKeys.standIn(schoolId, routeId, date, direction), true),
    ]);
    const vehicleId = standIn?.vehicleId ?? route.vehicleId;
    const vehicle = vehicleId
      ? await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, vehicleId), true)
      : null;
    const driver = (live?.tripId === tripId ? live.driverStaffId : undefined) ?? standIn?.driverStaffId ?? route.driverStaffId ?? vehicle?.driverStaffId;
    return [...new Set([driver, route.aideStaffId ?? vehicle?.aideStaffId].filter((id): id is string => !!id))];
  }

  private async open(context: RequestContext): Promise<DynamoDBDocumentClient> {
    const [transport, missing] = await Promise.all([academicFlagOn('acadTransport', context.tenantId), academicFlagOn('acadTransportMissing', context.tenantId)]);
    if (!transport || !missing) {
      throw new NotFoundException({ code: 'TRANSPORT_MISSING_DISABLED', message: 'Missing cases are not turned on for this school', meta: { flag: 'acadTransportMissing' } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private table(): string {
    return this.dynamoDb.getTableName();
  }
}
