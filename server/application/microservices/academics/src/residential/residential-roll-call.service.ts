/**
 * #1947 — roll call: a residence's head count for a session (morning, evening
 * or night) on the school's local date. The roster is every stay in the
 * residence that night; a leave of absence covering the date accounts for the
 * student, so they raise no absence alert. Wardens may save a sheet in parts
 * (marks merge); the sheet's version refuses a save made from a stale read.
 *
 * Under `acadRollCallAlerts`, a save that marks a boarder absent with no
 * leave covering the night tells the residence's wardens at once: a staff
 * inbox row each, and a messaging fan-out (#2164) for their devices, in the
 * same transaction as the sheet. Families are not messaged: a night absence is
 * checked by the warden first, who then calls home.
 *
 * Row (academics table, tenant partition):
 *   RES_ROLLCALL#{school}#{residence}#{date}#{session}
 */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type {
  RollCallAlertsQueryDto,
  RollCallAlertsResponseDto,
  RollCallSheetResponseDto,
  SaveRollCallDto,
} from '@aibrains/shared-types';
import { ROLL_CALL_SESSIONS, rollCallKeySchema } from '@aibrains/shared-types';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { MessagingQueue, fanoutItem, fanoutTransactPut, isPartyKey } from '../messaging/delivery/message-delivery';
import { sendIdFor } from '../messaging/messaging-common';
import type { MessageInboxEntity } from '../messaging/staff-messages.service';
import { ResidentialKeys, ResidentialService, failedAt, type Client, type ResidenceRoomRow, type ResidenceRow, type ResidencyRow } from './residential.service';
import type { ResidentialLeaveRow } from './residential-leave.service';

type Session = (typeof ROLL_CALL_SESSIONS)[number];
type Mark = SaveRollCallDto['marks'][number]['mark'];

export const RollCallKeys = {
  rollCall: (schoolId: string, residenceId: string, date: string, session: string) => `RES_ROLLCALL#${schoolId}#${residenceId}#${date}#${session}`,
};

export interface RollCallRow {
  tenantId: string;
  entityKey: string;
  entityType: 'RESIDENTIAL_ROLL_CALL';
  schoolId: string;
  residenceId: string;
  date: string;
  session: Session;
  version: number;
  marks: Record<string, { mark: Mark; note?: string; residencyId: string }>;
  takenBy: string;
  takenAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** Whether a leave accounts for the student on the night of `date` (school-local): from its exit day to the night before its return. */
export function leaveCovers(leave: Pick<ResidentialLeaveRow, 'status' | 'expectedOut' | 'expectedReturn' | 'actualOut' | 'actualReturn'>, date: string, timeZone: string): boolean {
  const day = (instant: string) => localIsoDate(timeZone, new Date(instant));
  const out = day(leave.actualOut ?? leave.expectedOut);
  switch (leave.status) {
    case 'out': return out <= date;
    case 'approved': return out <= date && date < day(leave.expectedReturn);
    case 'returned': return out <= date && date < day(leave.actualReturn ?? leave.expectedReturn);
    default: return false;
  }
}

/** A stay that had the student in the residence on the night of `date`: a move or end dated `date` means they slept elsewhere. */
export function stayCovers(stay: Pick<ResidencyRow, 'startDate' | 'endDate'>, date: string): boolean {
  return stay.startDate <= date && (!stay.endDate || stay.endDate > date);
}

@Injectable()
export class ResidentialRollCallService {
  private readonly logger = new Logger(ResidentialRollCallService.name);
  private readonly queue = new MessagingQueue();

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
    private readonly audit: AcademicAuditService,
    private readonly residential: ResidentialService,
  ) {}

  async sheet(schoolId: string, residenceId: string, rawDate: string, rawSession: string, context: RequestContext): Promise<RollCallSheetResponseDto> {
    const { date, session } = this.key(rawDate, rawSession);
    const client = this.residential.keeps(await this.gate(schoolId, context), residenceId);
    const timeZone = await this.timeZone(context);
    await this.residenceOf(client, schoolId, residenceId, context);
    const [roster, row] = await Promise.all([
      this.roster(client, schoolId, residenceId, date, context),
      this.dynamoDb.getItem<RollCallRow>(client, context.tenantId, RollCallKeys.rollCall(schoolId, residenceId, date, session)),
    ]);
    const leaves = await this.leavesOn(client, schoolId, date, timeZone, roster.map((s) => s.studentId), context);
    return this.view(client, schoolId, residenceId, date, session, roster, leaves, row, context);
  }

  async save(schoolId: string, residenceId: string, rawDate: string, rawSession: string, dto: SaveRollCallDto, context: RequestContext): Promise<RollCallSheetResponseDto> {
    const { date, session } = this.key(rawDate, rawSession);
    const client = this.residential.keeps(await this.gate(schoolId, context), residenceId);
    const timeZone = await this.timeZone(context);
    if (date > localIsoDate(timeZone)) {
      throw new BadRequestException({ code: 'ROLL_CALL_FUTURE', message: 'A roll call cannot be taken for a later date' });
    }
    const residence = await this.residenceOf(client, schoolId, residenceId, context);
    const key = RollCallKeys.rollCall(schoolId, residenceId, date, session);
    const [roster, current] = await Promise.all([
      this.roster(client, schoolId, residenceId, date, context),
      this.dynamoDb.getItem<RollCallRow>(client, context.tenantId, key),
    ]);
    if ((current?.version ?? 0) !== dto.version) {
      throw new ConflictException({ code: 'ROLL_CALL_CHANGED', message: 'Someone saved this roll call since it was opened; reload it', meta: { version: current?.version ?? 0 } });
    }
    const stays = new Map(roster.map((s) => [s.studentId, s]));
    const strangers = dto.marks.filter((m) => !stays.has(m.studentId)).map((m) => m.studentId);
    if (strangers.length) {
      throw new BadRequestException({ code: 'NOT_IN_RESIDENCE', message: 'These students were not staying in this residence that night', meta: { studentIds: strangers } });
    }
    const leaves = await this.leavesOn(client, schoolId, date, timeZone, roster.map((s) => s.studentId), context);
    const now = new Date().toISOString();
    const marks: RollCallRow['marks'] = { ...(current?.marks ?? {}) };
    for (const m of dto.marks) {
      marks[m.studentId] = { mark: m.mark, residencyId: stays.get(m.studentId)!.residencyId, ...(m.note && { note: m.note }) };
    }
    const row: RollCallRow = {
      tenantId: context.tenantId, entityKey: key, entityType: 'RESIDENTIAL_ROLL_CALL', schoolId, residenceId, date, session,
      version: dto.version + 1, marks, takenBy: current?.takenBy ?? context.userId, takenAt: current?.takenAt ?? now, updatedBy: context.userId, updatedAt: now,
    };
    const absentNow = (r: RollCallRow['marks']) => new Set(Object.entries(r).filter(([id, m]) => m.mark === 'absent' && !leaves.has(id)).map(([id]) => id));
    const before = absentNow(current?.marks ?? {});
    const newlyAbsent = [...absentNow(marks)].filter((id) => !before.has(id));
    const alert = newlyAbsent.length ? await this.alertWardens(client, residence, row, newlyAbsent, context) : undefined;
    await this.audit.commit(client, context, [
      {
        Put: {
          TableName: this.dynamoDb.getTableName(), Item: row,
          ...(current
            ? { ConditionExpression: 'version = :v', ExpressionAttributeValues: { ':v': current.version } }
            : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
        },
      },
      ...(alert?.items ?? []),
    ], [{
      schoolId, action: 'RESIDENTIAL_ROLL_CALL_SAVED', target: { type: 'residence', id: residenceId },
      after: { date, session, version: row.version, marked: dto.marks.length, newlyAbsent: newlyAbsent.length, ...(alert && { alertSendId: alert.sendId, wardensTold: alert.told }) },
    }]).catch((e) => {
      throw failedAt(e).includes(0)
        ? new ConflictException({ code: 'ROLL_CALL_CHANGED', message: 'Someone saved this roll call at the same time; reload it' })
        : e;
    });
    if (newlyAbsent.length) {
      this.logger.warn({ action: 'residential.roll_call_absent', schoolId, residenceId, date, session, absent: newlyAbsent.length, wardensTold: alert?.told ?? 0 });
    }
    if (alert?.fanout) await this.queue.dispatch(alert.fanout);
    return this.view(client, schoolId, residenceId, date, session, roster, leaves, row, context);
  }

  /** Students marked absent with no leave covering the night, and open residences whose roll call is missing. */
  async alerts(schoolId: string, query: RollCallAlertsQueryDto, context: RequestContext): Promise<RollCallAlertsResponseDto> {
    const { client, wardenOf } = await this.gate(schoolId, context);
    const timeZone = await this.timeZone(context);
    const [residences, stays] = await Promise.all([
      this.residential.all<ResidenceRow>(client, ResidentialKeys.residencePrefix(schoolId), context),
      this.residential.all<ResidencyRow>(client, ResidentialKeys.residencyPrefix(schoolId), context),
    ]);
    const open = residences.filter((r) => r.isActive && (!wardenOf || wardenOf.has(r.residenceId))).sort((a, b) => a.name.localeCompare(b.name));
    const present = stays.filter((s) => stayCovers(s, query.date));
    const residents = (id: string) => present.filter((s) => s.residenceId === id);
    const occupied = open.filter((r) => residents(r.residenceId).length > 0);
    const rows = occupied.length
      ? await this.dynamoDb.batchGetItems<RollCallRow>(client, occupied.map((r) => ({ tenantId: context.tenantId, entityKey: RollCallKeys.rollCall(schoolId, r.residenceId, query.date, query.session) })))
      : [];
    const byResidence = new Map(rows.map((r) => [r.residenceId, r]));
    const leaves = await this.leavesOn(client, schoolId, query.date, timeZone, present.map((s) => s.studentId), context);
    const absent = occupied.flatMap((r) => {
      const here = new Set(residents(r.residenceId).map((s) => s.studentId));
      return Object.entries(byResidence.get(r.residenceId)?.marks ?? {})
        .filter(([id, m]) => m.mark === 'absent' && here.has(id) && !leaves.has(id))
        .map(([studentId, m]) => ({ studentId, residenceId: r.residenceId, residenceName: r.name, ...(m.note && { note: m.note }) }));
    });
    const names = await this.residential.studentNames(client, absent.map((a) => a.studentId), context);
    return {
      date: query.date,
      session: query.session,
      absent: absent.map((a) => ({ ...a, ...(names.get(a.studentId) && { studentName: names.get(a.studentId) }) })),
      notTaken: occupied.filter((r) => !byResidence.has(r.residenceId)).map((r) => ({ residenceId: r.residenceId, residenceName: r.name, residents: residents(r.residenceId).length })),
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────

  /** The wardens' inbox rows and their device fan-out for boarders newly marked absent, for the save's transaction. */
  private async alertWardens(client: Client, residence: ResidenceRow, row: RollCallRow, absent: string[], context: RequestContext) {
    const wardens = residence.wardenStaffIds ?? [];
    if (!wardens.length || !(await academicFlagOn('acadRollCallAlerts', context.tenantId))) return undefined;
    const { schoolId, residenceId, date, session } = row;
    const sendId = sendIdFor(context.tenantId, schoolId, 'roll-call-absent', `${residenceId}#${date}#${session}#${row.version}`);
    const names = await this.residential.studentNames(client, absent, context);
    const who = absent.map((id) => names.get(id) ?? 'a boarder').join(', ');
    const subject = `Absent at ${session} roll call: ${residence.name}`;
    const body = `${absent.length} boarder${absent.length === 1 ? '' : 's'} marked absent on ${date} with no leave covering the night: ${who}. Check on them and call home if needed.`;
    const table = this.dynamoDb.getTableName();
    const at = row.updatedAt;
    const inbox: MessageInboxEntity[] = wardens.map((staffId) => ({
      tenantId: context.tenantId, entityKey: EntityKeyBuilder.messageInbox(schoolId, staffId, at, sendId), entityType: 'MESSAGE_INBOX',
      staffId, sendId, schoolId, subject, body, sectionIds: [], sentAt: at, sentBy: context.userId,
      createdAt: at, createdBy: context.userId, updatedAt: at, updatedBy: context.userId, version: 1,
    }) as MessageInboxEntity);
    const parties = wardens.map((id) => `staff:${id}`).filter(isPartyKey);
    const fanout = parties.length
      ? fanoutItem(context.tenantId, { schoolId, sendRef: `send:${sendId}`, recipients: parties, channels: ['push'] }, new Date(at))
      : undefined;
    return {
      sendId, told: wardens.length, fanout,
      items: [
        ...inbox.map((Item) => ({ Put: { TableName: table, Item, ConditionExpression: 'attribute_not_exists(entityKey)' } })),
        ...(fanout ? [fanoutTransactPut(table, fanout)] : []),
      ],
    };
  }

  /** Flag, then a residential manager or a warden (who works only in the residences they keep). */
  private async gate(schoolId: string, context: RequestContext): Promise<{ client: Client; wardenOf: Set<string> | null }> {
    if (!(await academicFlagOn('acadRollCall', context.tenantId))) {
      throw new ConflictException({ code: 'ROLL_CALL_DISABLED', message: 'Roll call is not turned on for this tenant', meta: { flag: 'acadRollCall' } });
    }
    return this.residential.access(schoolId, context);
  }

  private key(date: string, session: string): { date: string; session: Session } {
    const parsed = rollCallKeySchema.safeParse({ date, session });
    if (!parsed.success) {
      throw new BadRequestException({ code: 'ROLL_CALL_KEY_INVALID', message: `A roll call is named by a date (YYYY-MM-DD) and a session (${ROLL_CALL_SESSIONS.join(', ')})` });
    }
    return parsed.data as { date: string; session: Session };
  }

  /** Leave windows and "today" are school-local dates; with no time zone they cannot be told, so nothing is guessed. */
  async timeZone(context: RequestContext): Promise<string> {
    const timeZone = await this.identity.getTenantTimezone(context);
    if (!timeZone) {
      throw new ServiceUnavailableException({ code: 'TIMEZONE_UNAVAILABLE', message: 'The school time zone could not be read; try again' });
    }
    return timeZone;
  }

  private async residenceOf(client: Client, schoolId: string, residenceId: string, context: RequestContext): Promise<ResidenceRow> {
    const row = await this.dynamoDb.getItem<ResidenceRow>(client, context.tenantId, ResidentialKeys.residence(schoolId, residenceId));
    if (!row) throw new NotFoundException({ code: 'RESIDENCE_NOT_FOUND', message: `Residence ${residenceId} not found at the school` });
    return row;
  }

  private async roster(client: Client, schoolId: string, residenceId: string, date: string, context: RequestContext): Promise<ResidencyRow[]> {
    return (await this.residential.all<ResidencyRow>(client, ResidentialKeys.residencyPrefix(schoolId), context))
      .filter((s) => s.residenceId === residenceId && stayCovers(s, date));
  }

  /**
   * Leaves covering the night of `date` for these students. Open leaves come from their guard rows; a past
   * date also reads the school's leave history, since a leave that has since closed may have covered it.
   */
  async leavesOn(client: Client, schoolId: string, date: string, timeZone: string, studentIds: string[], context: RequestContext): Promise<Map<string, { leaveId: string; status: ResidentialLeaveRow['status'] }>> {
    const wanted = new Set(studentIds);
    if (!wanted.size) return new Map();
    let rows: ResidentialLeaveRow[];
    if (date < localIsoDate(timeZone)) {
      rows = await this.residential.all<ResidentialLeaveRow>(client, ResidentialKeys.leavePrefix(schoolId), context);
    } else {
      const open = (await this.residential.all<{ leaveId: string; studentId: string }>(client, ResidentialKeys.openLeavePrefix(schoolId), context)).filter((o) => wanted.has(o.studentId));
      rows = open.length
        ? await this.dynamoDb.batchGetItems<ResidentialLeaveRow>(client, open.map((o) => ({ tenantId: context.tenantId, entityKey: ResidentialKeys.leave(schoolId, o.leaveId) })))
        : [];
    }
    const covering = new Map<string, { leaveId: string; status: ResidentialLeaveRow['status'] }>();
    for (const l of rows) {
      if (wanted.has(l.studentId) && leaveCovers(l, date, timeZone)) covering.set(l.studentId, { leaveId: l.leaveId, status: l.status });
    }
    return covering;
  }

  private async view(
    client: Client, schoolId: string, residenceId: string, date: string, session: Session, roster: ResidencyRow[],
    leaves: Map<string, { leaveId: string; status: ResidentialLeaveRow['status'] }>, row: RollCallRow | null, context: RequestContext,
  ): Promise<RollCallSheetResponseDto> {
    const [names, rooms] = await Promise.all([
      this.residential.studentNames(client, roster.map((s) => s.studentId), context),
      this.residential.all<ResidenceRoomRow>(client, ResidentialKeys.roomPrefix(schoolId, residenceId), context),
    ]);
    const roomNames = new Map(rooms.map((r) => [r.roomId, r.name]));
    const residents = roster
      .map((s) => {
        const m = row?.marks[s.studentId];
        const leave = leaves.get(s.studentId);
        return {
          studentId: s.studentId, residencyId: s.residencyId, roomId: s.roomId, bed: s.bed,
          ...(names.get(s.studentId) && { studentName: names.get(s.studentId) }),
          ...(roomNames.get(s.roomId) && { roomName: roomNames.get(s.roomId) }),
          ...(leave && { leave }),
          ...(m && { mark: m.mark, ...(m.note && { note: m.note }) }),
        };
      })
      .sort((a, b) => (a.roomName ?? '').localeCompare(b.roomName ?? '', undefined, { numeric: true }) || a.bed.localeCompare(b.bed, undefined, { numeric: true }));
    const count = (mark: Mark) => residents.filter((r) => r.mark === mark && !(mark === 'absent' && r.leave)).length;
    return {
      schoolId, residenceId, date, session, version: row?.version ?? 0,
      ...(row && { takenBy: row.takenBy, takenAt: row.takenAt }),
      residents,
      counts: {
        residents: residents.length,
        onLeave: residents.filter((r) => r.leave).length,
        present: count('present'),
        late: count('late'),
        excused: count('excused'),
        absent: count('absent'),
        unmarked: residents.filter((r) => !r.mark && !r.leave).length,
      },
    };
  }
}
