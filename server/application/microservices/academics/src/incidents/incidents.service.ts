import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Guardian } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { ResidentialKeys, type ResidencyRow } from '../residential/residential.service';
import {
  INCIDENT_EDITABLE_FIELDS, INCIDENT_MAX_NOTES,
  type CloseIncidentInput, type CreateIncidentInput, type FamilyIncident, type FamilyIncidentListResponse, type Incident, type IncidentGuardian,
  type IncidentListItem, type IncidentListQuery, type IncidentListResponse, type IncidentNoteInput, type TellFamilyInput, type UpdateIncidentInput,
} from './incident.dto';
import {
  INCIDENT_LEADER_ROLES, INCIDENT_REPORTER_ROLES, IncidentKeys,
  canClose, canEdit, canRead, canTellFamily, decodeCursor, encodeCursor, firstName, hasLeft, idempotentIncidentId, incidentEntityType, incidentStudentEntityType,
  position, readOnly, studentName,
  type IncidentActor, type IncidentCaller, type IncidentNoteRow, type IncidentNoticeRow, type IncidentRow, type IncidentStudentRow, type StudentFacts,
} from './incident-rules';
import { readingGuardians } from '../common/record-access';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type StudentRow = StudentFacts & { guardians?: Guardian[] };
type Staff = { caller: IncidentCaller; scope: DataScope; client: DynamoDBDocumentClient };
type Recipient = IncidentGuardian & { userId: string };
export interface TellFamilyResult { incident: Incident; alreadyTold: boolean }

const PAGE = 50;
const GSI_PAGE = 200;
const GSI_MAX_PAGES = 20;
const SECTION_MAX_STUDENTS = 200;
/** Clock skew allowed on `occurredAt`; an incident cannot be reported for later. */
const FUTURE_SKEW_MS = 5 * 60_000;
const SOURCE = 'incidents.family_told';

/**
 * #2419 — incidents: report, list, open, edit, note, close and tell the
 * family. Rights follow the privacy review's table (incident-rules.ts): the
 * route permission (`incidents:*`) lets a request in, and the service decides
 * what each caller sees and may do. An incident the caller may not see is 404,
 * so ids cannot be probed. Logs, errors, audit rows and events carry ids,
 * kind, action and counts only, never what anyone wrote or a student's name.
 * Off (404 INCIDENTS_DISABLED) until `acadIncidents` is on.
 */
@Injectable()
export class IncidentsService {
  private readonly logger = new Logger(IncidentsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identity: IdentityClientService,
    private readonly wardens: ResidentialWardensService,
    private readonly audit: AcademicAuditService,
    private readonly systemMessages: SystemMessagesService,
  ) {}

  async create(dto: CreateIncidentInput, context: RequestContext): Promise<Incident> {
    const staff = await this.staff(dto.schoolId, context);
    const { caller, client } = staff;
    const studentIds = dto.students.map((s) => s.studentId);
    const incidentId = dto.idempotencyKey ? idempotentIncidentId(context.tenantId, dto.schoolId, context.userId, dto.idempotencyKey) : randomUUID();
    if (dto.idempotencyKey) {
      const first = await this.alreadyReported(client, context, dto.schoolId, incidentId, caller);
      if (first) return first;
    }
    if (!caller.leader && !caller.reporter && !studentIds.every((id) => caller.residents.has(id))) {
      throw new ForbiddenException({ code: 'INCIDENT_STUDENT_NOT_IN_RESIDENCE', message: 'A warden reports only for students of their own residences' });
    }
    const students = await this.students(client, context, studentIds);
    this.assertAtSchool(studentIds, students, dto.schoolId);
    const occurredAt = this.when(dto.occurredAt);
    const by = await this.actor(context, staff.scope);
    const now = new Date().toISOString();
    const row: IncidentRow = {
      tenantId: context.tenantId,
      entityKey: IncidentKeys.incident(dto.schoolId, incidentId),
      entityType: incidentEntityType(dto.kind),
      gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId),
      gsi1sk: IncidentKeys.sort(occurredAt, incidentId),
      incidentId,
      schoolId: dto.schoolId,
      kind: dto.kind,
      status: 'open',
      occurredAt,
      ...(dto.location && { location: dto.location }),
      summary: dto.summary,
      ...(dto.whatWasDone && { whatWasDone: dto.whatWasDone }),
      ...(dto.howTheyAreNow && { howTheyAreNow: dto.howTheyAreNow }),
      studentIds,
      reportedBy: by,
      reportedAt: now,
      notes: [],
      familyNotices: {},
      isActive: true,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    const table = this.dynamoDb.getTableName();
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        ...studentIds.map((studentId) => ({ Put: { TableName: table, Item: this.studentRow(row, studentId, now) } })),
      ], [{
        schoolId: dto.schoolId, action: 'INCIDENT_REPORTED', target: { type: 'incident', id: incidentId },
        after: { kind: dto.kind, studentIds, studentCount: studentIds.length },
      }]);
    } catch (error) {
      // Two retries with one key racing: the loser answers the winner's incident.
      const first = dto.idempotencyKey && (error as { name?: string }).name === 'TransactionCanceledException'
        ? await this.alreadyReported(client, context, dto.schoolId, incidentId, caller)
        : null;
      if (first) return first;
      throw error;
    }
    this.logger.log({ action: 'incident.reported', incidentId, kind: dto.kind, students: studentIds.length });
    return this.toIncident(client, context, row, caller, students);
  }

  /** The incident a create with this idempotency key already made, or null. */
  private async alreadyReported(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, incidentId: string, caller: IncidentCaller): Promise<Incident | null> {
    const row = await this.dynamoDb.getItem<IncidentRow>(client, context.tenantId, IncidentKeys.incident(schoolId, incidentId), true);
    if (!row || row.isActive === false || row.schoolId !== schoolId) return null;
    if (row.reportedBy.userId !== caller.userId) throw notFound(incidentId);
    const students = await this.students(client, context, row.studentIds);
    if (!canRead(row, caller, students)) throw notFound(incidentId);
    this.logger.log({ action: 'incident.report_repeated', incidentId, kind: row.kind });
    return this.toIncident(client, context, row, caller, students);
  }

  async list(q: IncidentListQuery, context: RequestContext): Promise<IncidentListResponse> {
    const { caller, client } = await this.staff(q.schoolId, context);
    const after = q.cursor ? decodeCursor(q.cursor) : undefined;
    if (after === null) throw new BadRequestException({ code: 'INCIDENT_CURSOR_INVALID', message: 'The cursor is not one this list gave out' });
    const students = new Map<string, StudentRow>();
    const visible = async (rows: IncidentRow[]) => {
      await this.loadStudents(client, context, rows.flatMap((r) => r.studentIds), students);
      return rows.filter((r) => r.isActive !== false && r.schoolId === q.schoolId && (!q.status || r.status === q.status) && canRead(r, caller, students));
    };

    let items: IncidentRow[];
    let nextCursor: string | null = null;
    if (q.studentId || q.sectionId) {
      let ids = q.sectionId ? await this.sectionStudents(client, context, q.schoolId, q.sectionId) : [q.studentId as string];
      if (q.studentId) ids = ids.filter((id) => id === q.studentId);
      const rows = await this.incidentsOf(client, context, q.schoolId, ids);
      const from = after ? IncidentKeys.sort(after.occurredAt, after.incidentId) : undefined;
      const all = (await visible(rows)).sort((a, b) => position(b).localeCompare(position(a))).filter((r) => !from || position(r) < from);
      items = all.slice(0, PAGE);
      if (all.length > PAGE) nextCursor = encodeCursor(items[PAGE - 1]);
    } else {
      const hi = after ? IncidentKeys.sort(after.occurredAt, after.incidentId) : 'INCIDENT#~';
      const found: IncidentRow[] = [];
      let startKey: Record<string, unknown> | undefined;
      let pages = 0;
      let last: IncidentRow | undefined;
      do {
        const r = await client.send(new QueryCommand({
          TableName: this.dynamoDb.getTableName(),
          IndexName: 'GSI1',
          KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi',
          ExpressionAttributeValues: { ':pk': GSIKeyBuilder.schoolScope(context.tenantId, q.schoolId), ':lo': 'INCIDENT#', ':hi': hi },
          ScanIndexForward: false,
          Limit: GSI_PAGE,
          ExclusiveStartKey: startKey,
        }));
        const page = ((r.Items ?? []) as IncidentRow[]).filter((row) => row.gsi1sk !== hi && (row.entityType === 'DISCIPLINE_INCIDENT' || row.entityType === 'CARE_INCIDENT'));
        for (const row of await visible(page)) {
          found.push(row);
          if (found.length > PAGE) break;
        }
        last = page[page.length - 1] ?? last;
        startKey = r.LastEvaluatedKey;
        pages++;
      } while (startKey && found.length <= PAGE && pages < GSI_MAX_PAGES);
      items = found.slice(0, PAGE);
      if (found.length > PAGE) nextCursor = encodeCursor(items[PAGE - 1]);
      else if (startKey && last) nextCursor = encodeCursor(last);
    }
    return { items: items.map((r) => this.toListItem(r, students)), nextCursor };
  }

  async get(schoolId: string, incidentId: string, context: RequestContext): Promise<Incident> {
    const { caller, client } = await this.staff(schoolId, context);
    const { row, students } = await this.readable(client, context, schoolId, incidentId, caller);
    return this.toIncident(client, context, row, caller, students);
  }

  async update(incidentId: string, dto: UpdateIncidentInput, context: RequestContext): Promise<Incident> {
    const staff = await this.staff(dto.schoolId, context);
    const { caller, client } = staff;
    const { row, students } = await this.readable(client, context, dto.schoolId, incidentId, caller);
    this.assertWritable(row, students);
    if (row.status === 'closed') throw closed(incidentId);
    if (row.reportedBy.userId !== caller.userId) {
      throw new ForbiddenException({ code: 'INCIDENT_EDIT_NOT_ALLOWED', message: 'Only the person who reported an incident can edit it, until it is closed' });
    }
    const studentIds = dto.students ? dto.students.map((s) => s.studentId) : row.studentIds;
    const added = studentIds.filter((id) => !row.studentIds.includes(id));
    const removed = row.studentIds.filter((id) => !studentIds.includes(id));
    if (removed.some((id) => row.familyNotices[id])) {
      throw new ConflictException({ code: 'INCIDENT_STUDENT_FAMILY_TOLD', message: 'A student whose family has been told stays on the incident' });
    }
    if (added.length) {
      if (!caller.leader && !caller.reporter && !added.every((id) => caller.residents.has(id))) {
        throw new ForbiddenException({ code: 'INCIDENT_STUDENT_NOT_IN_RESIDENCE', message: 'A warden reports only for students of their own residences' });
      }
      await this.loadStudents(client, context, added, students);
      this.assertAtSchool(added, students, dto.schoolId);
    }
    const occurredAt = dto.occurredAt ? this.when(dto.occurredAt) : row.occurredAt;
    const now = new Date().toISOString();
    const next: IncidentRow = {
      ...row,
      occurredAt,
      gsi1sk: IncidentKeys.sort(occurredAt, incidentId),
      ...(dto.location !== undefined && { location: dto.location }),
      ...(dto.summary !== undefined && { summary: dto.summary }),
      ...(dto.whatWasDone !== undefined && { whatWasDone: dto.whatWasDone }),
      ...(dto.howTheyAreNow !== undefined && { howTheyAreNow: dto.howTheyAreNow }),
      studentIds,
      updatedAt: now, updatedBy: context.userId, version: row.version + 1,
    };
    const table = this.dynamoDb.getTableName();
    const changed = INCIDENT_EDITABLE_FIELDS.filter((f) => dto[f] !== undefined);
    await this.write(incidentId, () => this.audit.commit(client, context, [
      { Put: { TableName: table, Item: next, ConditionExpression: '#version = :v AND #status = :open', ExpressionAttributeNames: { '#version': 'version', '#status': 'status' }, ExpressionAttributeValues: { ':v': row.version, ':open': 'open' } } },
      ...removed.map((id): TransactItem => ({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: IncidentKeys.student(dto.schoolId, id, incidentId) } } })),
      ...added.map((id): TransactItem => ({ Put: { TableName: table, Item: this.studentRow(next, id, now) } })),
    ], [{
      schoolId: dto.schoolId, action: 'INCIDENT_EDITED', target: { type: 'incident', id: incidentId },
      after: { kind: row.kind, fields: changed, studentsAdded: added, studentsRemoved: removed },
    }]));
    this.logger.log({ action: 'incident.edited', incidentId, kind: row.kind, fields: changed.length, students: studentIds.length });
    return this.toIncident(client, context, next, caller, students);
  }

  async addNote(incidentId: string, dto: IncidentNoteInput, context: RequestContext): Promise<Incident> {
    const staff = await this.staff(dto.schoolId, context);
    const { caller, client } = staff;
    const { row, students } = await this.readable(client, context, dto.schoolId, incidentId, caller);
    this.assertWritable(row, students);
    const afterClose = row.status === 'closed';
    if (afterClose && !dto.reason) {
      throw new BadRequestException({ code: 'INCIDENT_CORRECTION_REASON_REQUIRED', message: 'The incident is closed: a correction needs a reason' });
    }
    if (row.notes.length >= INCIDENT_MAX_NOTES) {
      throw new ConflictException({ code: 'INCIDENT_NOTES_FULL', message: `An incident keeps at most ${INCIDENT_MAX_NOTES} notes` });
    }
    const now = new Date().toISOString();
    const note: IncidentNoteRow = { noteId: randomUUID(), text: dto.text, ...(dto.reason && { reason: dto.reason }), by: await this.actor(context, staff.scope), at: now, afterClose };
    await this.write(incidentId, () => this.audit.commit(client, context, [{
      Update: {
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET notes = list_append(notes, :note), updatedAt = :now, updatedBy = :by, #version = #version + :one',
        ConditionExpression: '#version = :v',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':note': [note], ':now': now, ':by': context.userId, ':one': 1, ':v': row.version },
      },
    }], [{
      schoolId: dto.schoolId, action: afterClose ? 'INCIDENT_CORRECTED' : 'INCIDENT_NOTE_ADDED', target: { type: 'incident', id: incidentId },
      after: { kind: row.kind, noteId: note.noteId, afterClose },
    }]));
    this.logger.log({ action: afterClose ? 'incident.corrected' : 'incident.note_added', incidentId, kind: row.kind, notes: row.notes.length + 1 });
    return this.toIncident(client, context, { ...row, notes: [...row.notes, note], updatedAt: now, updatedBy: context.userId, version: row.version + 1 }, caller, students);
  }

  async close(incidentId: string, dto: CloseIncidentInput, context: RequestContext): Promise<Incident> {
    const staff = await this.staff(dto.schoolId, context);
    const { caller, client } = staff;
    const { row, students } = await this.readable(client, context, dto.schoolId, incidentId, caller);
    this.assertWritable(row, students);
    if (!caller.leader) throw new ForbiddenException({ code: 'INCIDENT_CLOSE_NOT_ALLOWED', message: 'Only a school leader or the counselor closes an incident' });
    if (row.status === 'closed') throw closed(incidentId);
    const by = await this.actor(context, staff.scope);
    const now = new Date().toISOString();
    await this.write(incidentId, () => this.audit.commit(client, context, [{
      Update: {
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET #status = :closed, actionTaken = :action, closedBy = :closer, closedAt = :now, updatedAt = :now, updatedBy = :by, #version = #version + :one',
        ConditionExpression: '#version = :v AND #status = :open',
        ExpressionAttributeNames: { '#version': 'version', '#status': 'status' },
        ExpressionAttributeValues: { ':closed': 'closed', ':open': 'open', ':action': dto.actionTaken, ':closer': by, ':now': now, ':by': context.userId, ':one': 1, ':v': row.version },
      },
    }], [{
      schoolId: dto.schoolId, action: 'INCIDENT_CLOSED', target: { type: 'incident', id: incidentId },
      before: { status: 'open' }, after: { kind: row.kind, status: 'closed' },
    }]));
    this.logger.log({ action: 'incident.closed', incidentId, kind: row.kind });
    return this.toIncident(client, context, { ...row, status: 'closed', actionTaken: dto.actionTaken, closedBy: by, closedAt: now, updatedAt: now, updatedBy: context.userId, version: row.version + 1 }, caller, students);
  }

  /**
   * A deliberate step for one child: the message is kept as sent, and only
   * that child's family sees it. Asking again for a family already told
   * answers the incident as it stands, with the first notice, and sends nothing.
   */
  async tellFamily(incidentId: string, dto: TellFamilyInput, context: RequestContext): Promise<TellFamilyResult> {
    const staff = await this.staff(dto.schoolId, context);
    const { caller, client } = staff;
    const { row, students } = await this.readable(client, context, dto.schoolId, incidentId, caller);
    this.assertWritable(row, students);
    if (!caller.leader) throw new ForbiddenException({ code: 'INCIDENT_TELL_FAMILY_NOT_ALLOWED', message: 'Only a school leader or the counselor tells the family' });
    if (!row.studentIds.includes(dto.studentId)) {
      throw new NotFoundException({ code: 'INCIDENT_STUDENT_NOT_ON_INCIDENT', message: 'This student is not on the incident', meta: { incidentId, studentId: dto.studentId } });
    }
    if (row.familyNotices[dto.studentId]) return this.alreadyTold(client, context, row, caller, students, dto.studentId);
    const by = await this.actor(context, staff.scope);
    const now = new Date().toISOString();
    const notice: IncidentNoticeRow = {
      tenantId: context.tenantId,
      entityKey: IncidentKeys.notice(dto.schoolId, dto.studentId, incidentId),
      entityType: 'INCIDENT_ACKNOWLEDGEMENT',
      incidentId, schoolId: dto.schoolId, studentId: dto.studentId, kind: row.kind, occurredAt: row.occurredAt,
      message: dto.message, toldAt: now, toldBy: by,
    };
    const table = this.dynamoDb.getTableName();
    const commit = () => this.audit.commit(client, context, [
      { Put: { TableName: table, Item: notice, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: row.entityKey },
          UpdateExpression: 'SET familyNotices.#sid = :notice, updatedAt = :now, updatedBy = :by, #version = #version + :one',
          ConditionExpression: '#version = :v',
          ExpressionAttributeNames: { '#version': 'version', '#sid': dto.studentId },
          ExpressionAttributeValues: { ':notice': { toldAt: now, toldBy: by }, ':now': now, ':by': context.userId, ':one': 1, ':v': row.version },
        },
      },
    ], [{
      schoolId: dto.schoolId, action: 'INCIDENT_FAMILY_TOLD', target: { type: 'incident', id: incidentId },
      after: { kind: row.kind, studentId: dto.studentId },
    }]);
    try {
      await this.write(incidentId, commit);
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      // A second send racing the first: when the family is told now, answer that and send nothing.
      const again = await this.readable(client, context, dto.schoolId, incidentId, caller);
      if (!again.row.familyNotices?.[dto.studentId]) throw error;
      return this.alreadyTold(client, context, again.row, caller, again.students, dto.studentId);
    }
    const recipients = await this.deliver(client, context, row, dto.studentId);
    this.logger.log({ action: 'incident.family_told', incidentId, kind: row.kind, recipients });
    const incident = await this.toIncident(client, context, { ...row, familyNotices: { ...row.familyNotices, [dto.studentId]: { toldAt: now, toldBy: by } }, updatedAt: now, updatedBy: context.userId, version: row.version + 1 }, caller, students);
    return { incident, alreadyTold: false };
  }

  private async alreadyTold(client: DynamoDBDocumentClient, context: RequestContext, row: IncidentRow, caller: IncidentCaller, students: Map<string, StudentRow>, studentId: string): Promise<TellFamilyResult> {
    this.logger.log({ action: 'incident.family_already_told', incidentId: row.incidentId, kind: row.kind, studentId });
    return { incident: await this.toIncident(client, context, row, caller, students), alreadyTold: true };
  }

  /** What the school told this family about their own child, newest first. */
  async familyList(studentId: string, context: RequestContext): Promise<FamilyIncidentListResponse> {
    const { client, schoolId } = await this.family(studentId, context);
    const rows = await queryEveryPage<IncidentNoticeRow>(async (startKey, limit) => {
      const r = await this.dynamoDb.query<IncidentNoticeRow>(client, context.tenantId, IncidentKeys.noticePrefix(schoolId, studentId), undefined, undefined, undefined, limit, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const items = rows
      .filter((n) => n.entityType === 'INCIDENT_ACKNOWLEDGEMENT' && n.studentId === studentId)
      .sort((a, b) => b.toldAt.localeCompare(a.toldAt))
      .map(toFamilyIncident);
    return { items };
  }

  /** "I've read it". Saying it twice keeps the first time. */
  async acknowledge(incidentId: string, studentId: string, context: RequestContext): Promise<FamilyIncident> {
    const { client, schoolId, guardian } = await this.family(studentId, context);
    const notice = await this.dynamoDb.getItem<IncidentNoticeRow>(client, context.tenantId, IncidentKeys.notice(schoolId, studentId, incidentId), true);
    if (!notice || notice.studentId !== studentId) throw notFound(incidentId);
    if (notice.acknowledgedAt) return toFamilyIncident(notice);
    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    try {
      await this.audit.commit(client, context, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: notice.entityKey },
            UpdateExpression: 'SET acknowledgedAt = :at, acknowledgedBy = :by',
            ConditionExpression: 'attribute_exists(entityKey) AND attribute_not_exists(acknowledgedAt)',
            ExpressionAttributeValues: { ':at': now, ':by': context.userId },
          },
        },
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: IncidentKeys.incident(schoolId, incidentId) },
            UpdateExpression: 'SET familyNotices.#sid.acknowledgedAt = :at, familyNotices.#sid.acknowledgedBy = :who',
            ConditionExpression: 'attribute_exists(familyNotices.#sid)',
            ExpressionAttributeNames: { '#sid': studentId },
            ExpressionAttributeValues: { ':at': now, ':who': guardianOf(guardian) },
          },
        },
      ], [{
        schoolId, action: 'INCIDENT_FAMILY_ACKNOWLEDGED', target: { type: 'incident', id: incidentId },
        after: { kind: notice.kind, studentId },
      }]);
    } catch (error) {
      if ((error as { name?: string }).name !== 'TransactionCanceledException') throw error;
      const again = await this.dynamoDb.getItem<IncidentNoticeRow>(client, context.tenantId, notice.entityKey, true);
      if (again?.acknowledgedAt) return toFamilyIncident(again);
      throw notFound(incidentId);
    }
    this.logger.log({ action: 'incident.family_acknowledged', incidentId, kind: notice.kind });
    return toFamilyIncident({ ...notice, acknowledgedAt: now, acknowledgedBy: context.userId });
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadIncidents', context.tenantId))) {
      throw new NotFoundException({ code: 'INCIDENTS_DISABLED', message: 'Incidents are not turned on for this school' });
    }
  }

  /** The staff caller at this school, scope resolved first; a family, a student or a role with no row in the table is refused. */
  private async staff(schoolId: string, context: RequestContext): Promise<Staff> {
    await this.assertOn(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (role === 'Parent' || role === 'Student' || scope.type === 'student') {
      throw new ForbiddenException({ code: 'INCIDENTS_STAFF_ONLY', message: 'This incident view is for school staff' });
    }
    const leader = INCIDENT_LEADER_ROLES.has(role);
    const reporter = INCIDENT_REPORTER_ROLES.has(role);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const residents = leader ? new Set<string>() : await this.residents(client, context, schoolId);
    if (!leader && !reporter && residents.size === 0) {
      throw new ForbiddenException({ code: 'INCIDENTS_NOT_ALLOWED', message: 'Your role does not work with incidents' });
    }
    return { caller: { userId: context.userId, role, leader, reporter, residents }, scope, client };
  }

  /** Students staying now in a residence the caller keeps as a warden. */
  private async residents(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string): Promise<Set<string>> {
    const kept = await this.wardens.wardenOf(context, schoolId);
    if (kept.size === 0) return new Set();
    const stays = await queryEveryPage<ResidencyRow>(async (startKey, limit) => {
      const r = await this.dynamoDb.query<ResidencyRow>(client, context.tenantId, ResidentialKeys.residencyPrefix(schoolId), undefined, undefined, undefined, limit, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return new Set(stays.filter((s) => s.entityType === 'RESIDENCY' && s.status === 'active' && kept.has(s.residenceId)).map((s) => s.studentId));
  }

  /**
   * A family caller for their own child: the scope is resolved at the
   * child's own school, and the caller must hold a live guardian link without
   * a contact restriction. Anything else is 404.
   */
  private async family(studentId: string, context: RequestContext): Promise<{ client: DynamoDBDocumentClient; schoolId: string; guardian: Guardian }> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDb.getItem<StudentRow>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    const schoolId = student?.primarySchoolId;
    if (!student || !schoolId) throw studentNotFound(studentId);
    try {
      await this.dataScope.resolveScope(context.userId, schoolId, context);
    } catch (error) {
      if (error instanceof ForbiddenException) throw studentNotFound(studentId);
      throw error;
    }
    const guardian = readingGuardians(student).find((g) => g.userId === context.userId);
    if (!guardian || guardian.contactRestricted) throw studentNotFound(studentId);
    const link = await this.dynamoDb.getItem<{ studentId: string }>(client, context.tenantId, EntityKeyBuilder.guardianLink(context.userId, studentId));
    if (!link) throw studentNotFound(studentId);
    return { client, schoolId, guardian };
  }

  private async readable(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, incidentId: string, caller: IncidentCaller) {
    const row = await this.dynamoDb.getItem<IncidentRow>(client, context.tenantId, IncidentKeys.incident(schoolId, incidentId), true);
    if (!row || row.isActive === false || row.schoolId !== schoolId) throw notFound(incidentId);
    const students = await this.students(client, context, row.studentIds);
    if (!canRead(row, caller, students)) throw notFound(incidentId);
    return { row, students };
  }

  private assertWritable(row: IncidentRow, students: Map<string, StudentFacts>): void {
    if (readOnly(row, students)) {
      throw new ConflictException({ code: 'INCIDENT_READ_ONLY', message: 'Every student on this incident has left the school; the record is kept read-only', meta: { incidentId: row.incidentId } });
    }
  }

  private assertAtSchool(ids: string[], students: Map<string, StudentFacts>, schoolId: string): void {
    const missing = ids.filter((id) => hasLeft(students.get(id), schoolId));
    if (missing.length) {
      throw new BadRequestException({ code: 'INCIDENT_STUDENT_NOT_AT_SCHOOL', message: 'Every student must be a current student of this school', meta: { studentIds: missing } });
    }
  }

  private when(iso: string): string {
    const t = Date.parse(iso);
    if (t > Date.now() + FUTURE_SKEW_MS) {
      throw new BadRequestException({ code: 'INCIDENT_IN_FUTURE', message: 'An incident is reported after it happened' });
    }
    return new Date(t).toISOString();
  }

  /** The writer's name as staff records have it now; a failed lookup leaves a neutral label and never blocks the record. */
  private async actor(context: RequestContext, scope: DataScope): Promise<IncidentActor> {
    let staffId = scope.staffId ?? null;
    try {
      if (!staffId) staffId = (await this.identity.getOwnStaffId(context.userId, context)).staffId ?? null;
      const staff = staffId ? await this.identity.getStaffIfExists(staffId, context) : null;
      const name = staff ? [staff.firstName, staff.lastSurname].filter(Boolean).join(' ') : '';
      if (name) return { userId: context.userId, staffId, name };
    } catch {
      this.logger.warn({ action: 'incident.actor_name_unavailable' });
    }
    return { userId: context.userId, staffId, name: context.role === 'TenantAdmin' ? 'School administrator' : 'School staff' };
  }

  private async students(client: DynamoDBDocumentClient, context: RequestContext, ids: string[]): Promise<Map<string, StudentRow>> {
    const found = new Map<string, StudentRow>();
    await this.loadStudents(client, context, ids, found);
    return found;
  }

  private async loadStudents(client: DynamoDBDocumentClient, context: RequestContext, ids: string[], into: Map<string, StudentRow>): Promise<void> {
    const wanted = [...new Set(ids)].filter((id) => !into.has(id));
    if (!wanted.length) return;
    const rows = await this.dynamoDb.batchGetItems<StudentRow & { tenantId: string }>(client, wanted.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    for (const s of rows) {
      if (s.tenantId === context.tenantId) into.set(s.studentId, s);
    }
  }

  private async sectionStudents(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, sectionId: string): Promise<string[]> {
    const rows = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const r = await this.dynamoDb.query<SectionEnrollment>(client, context.tenantId, `SEC_ENROLL#${schoolId}#${sectionId}#`, undefined, undefined, undefined, limit, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return [...new Set(rows.filter((e) => e.isActive !== false).map((e) => e.studentId))].slice(0, SECTION_MAX_STUDENTS);
  }

  private async incidentsOf(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, studentIds: string[]): Promise<IncidentRow[]> {
    const incidentIds = new Set<string>();
    for (const studentId of studentIds) {
      const links = await queryEveryPage<IncidentStudentRow>(async (startKey, limit) => {
        const r = await this.dynamoDb.query<IncidentStudentRow>(client, context.tenantId, IncidentKeys.studentPrefix(schoolId, studentId), undefined, undefined, undefined, limit, startKey);
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      });
      for (const l of links) incidentIds.add(l.incidentId);
    }
    const rows = await this.dynamoDb.batchGetItems<IncidentRow>(client, [...incidentIds].map((id) => ({ tenantId: context.tenantId, entityKey: IncidentKeys.incident(schoolId, id) })));
    return rows.filter((r) => r.tenantId === context.tenantId);
  }

  private studentRow(row: IncidentRow, studentId: string, now: string): IncidentStudentRow {
    return {
      tenantId: row.tenantId,
      entityKey: IncidentKeys.student(row.schoolId, studentId, row.incidentId),
      entityType: incidentStudentEntityType(row.kind),
      incidentId: row.incidentId, schoolId: row.schoolId, studentId, kind: row.kind, createdAt: now,
    };
  }

  /** A concurrent change between our read and write is 409, never a silent overwrite. */
  private async write(incidentId: string, commit: () => Promise<unknown>): Promise<void> {
    try {
      await commit();
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'INCIDENT_CHANGED', message: 'The incident changed meanwhile; read it again and retry', meta: { incidentId } });
      }
      throw error;
    }
  }

  /**
   * In-app and push to the child's linked guardians without a contact
   * restriction. The preview names only the child's first name; the message
   * itself is read in the app after sign-in. No SMS. A failure is logged and
   * never undoes the record.
   */
  private async deliver(client: DynamoDBDocumentClient, context: RequestContext, row: IncidentRow, studentId: string): Promise<number> {
    try {
      const student = await this.dynamoDb.getItem<StudentRow>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      if (!student) return 0;
      const recipients = [...new Set(((await this.recipients(client, context, [student])).get(studentId) ?? []).map((r) => `guardian:${r.userId}`))];
      if (recipients.length === 0) return 0;
      const sent = await this.systemMessages.send({ tenantId: context.tenantId }, {
        schoolId: row.schoolId, source: SOURCE, dedupeKey: `${row.incidentId}:${studentId}`, category: 'notice',
        recipients, studentId,
        title: `A note from school about ${firstName(student)}`.slice(0, 120),
        pushTitle: 'A note from school',
        body: 'Open the app to read it.',
        link: `/incidents/${row.incidentId}?studentId=${studentId}`,
        channels: ['in_app', 'push'],
      });
      return sent.recipients;
    } catch (error) {
      this.logger.warn({ action: 'incident.family_delivery_failed', incidentId: row.incidentId, error: (error as { code?: string; name?: string }).code ?? (error as { name?: string }).name ?? 'unknown' });
      return 0;
    }
  }

  /**
   * The guardians a tell-family reaches, per student: a portal account with a
   * live guardian link and no contact restriction. Names and relation only.
   */
  private async recipients(client: DynamoDBDocumentClient, context: RequestContext, students: StudentRow[]): Promise<Map<string, Recipient[]>> {
    const candidates = students.flatMap((s) => readingGuardians(s)
      .filter((g): g is Guardian & { userId: string } => !!g.userId && !g.contactRestricted)
      .map((g) => ({ studentId: s.studentId, g })));
    const links = await this.dynamoDb.batchGetItems<{ tenantId: string; entityKey: string; studentId?: string }>(client,
      [...new Set(candidates.map((c) => EntityKeyBuilder.guardianLink(c.g.userId, c.studentId)))].map((entityKey) => ({ tenantId: context.tenantId, entityKey })));
    const live = new Set(links.filter((l) => l.tenantId === context.tenantId).map((l) => l.entityKey));
    const out = new Map<string, Recipient[]>(students.map((s) => [s.studentId, []]));
    for (const { studentId, g } of candidates) {
      const list = out.get(studentId) as Recipient[];
      if (live.has(EntityKeyBuilder.guardianLink(g.userId, studentId)) && !list.some((r) => r.userId === g.userId)) {
        list.push({ userId: g.userId, ...guardianOf(g) });
      }
    }
    return out;
  }

  private toListItem(row: IncidentRow, students: Map<string, StudentFacts>): IncidentListItem {
    return {
      incidentId: row.incidentId,
      schoolId: row.schoolId,
      kind: row.kind,
      status: row.status,
      occurredAt: row.occurredAt,
      location: row.location ?? null,
      summary: row.summary,
      whatWasDone: row.whatWasDone ?? null,
      howTheyAreNow: row.howTheyAreNow ?? null,
      studentCount: row.studentIds.length,
      students: row.studentIds.map((id) => ({ studentId: id, name: studentName(students.get(id)) })),
      reportedBy: { staffId: row.reportedBy.staffId, name: row.reportedBy.name },
      reportedAt: row.reportedAt,
      closedAt: row.closedAt ?? null,
      familyToldCount: Object.keys(row.familyNotices ?? {}).length,
      familyNotices: Object.entries(row.familyNotices ?? {})
        .map(([studentId, n]) => ({
          studentId, toldAt: n.toldAt, toldBy: { name: n.toldBy.name }, acknowledgedAt: n.acknowledgedAt ?? null,
          acknowledgedBy: n.acknowledgedBy ? { name: n.acknowledgedBy.name, relation: n.acknowledgedBy.relation ?? null } : null,
        }))
        .sort((a, b) => a.toldAt.localeCompare(b.toldAt)),
    };
  }

  private async toIncident(client: DynamoDBDocumentClient, context: RequestContext, row: IncidentRow, caller: IncidentCaller, students: Map<string, StudentRow>): Promise<Incident> {
    const tell = canTellFamily(row, caller, students);
    let familyRecipients: Incident['familyRecipients'] = [];
    if (tell) {
      const reach = await this.recipients(client, context, row.studentIds.map((id) => students.get(id) ?? { studentId: id }));
      familyRecipients = row.studentIds.map((studentId) => ({
        studentId,
        recipients: (reach.get(studentId) ?? []).map(({ name, relation }) => ({ name, relation })),
      }));
    }
    return {
      ...this.toListItem(row, students),
      actionTaken: row.actionTaken ?? null,
      closedBy: row.closedBy ? { name: row.closedBy.name } : null,
      notes: row.notes.map((n) => ({ noteId: n.noteId, text: n.text, reason: n.reason ?? null, by: { name: n.by.name }, at: n.at, afterClose: n.afterClose })),
      canEdit: canEdit(row, caller, students),
      canClose: canClose(row, caller, students),
      canTellFamily: tell,
      familyRecipients,
    };
  }
}

function guardianOf(g: Pick<Guardian, 'firstName' | 'lastName' | 'relationship'>): IncidentGuardian {
  return { name: [g.firstName, g.lastName].filter(Boolean).join(' ') || 'Guardian', relation: g.relationship ?? null };
}

function toFamilyIncident(n: IncidentNoticeRow): FamilyIncident {
  return {
    incidentId: n.incidentId,
    studentId: n.studentId,
    kind: n.kind,
    occurredAt: n.occurredAt,
    message: n.message,
    toldAt: n.toldAt,
    acknowledgedAt: n.acknowledgedAt ?? null,
  };
}

function notFound(incidentId: string): NotFoundException {
  return new NotFoundException({ code: 'INCIDENT_NOT_FOUND', message: 'No such incident', meta: { incidentId } });
}

function studentNotFound(studentId: string): NotFoundException {
  return new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student', meta: { studentId } });
}

function closed(incidentId: string): ConflictException {
  return new ConflictException({ code: 'INCIDENT_CLOSED', message: 'The incident is closed; add a correction note with a reason instead', meta: { incidentId } });
}
