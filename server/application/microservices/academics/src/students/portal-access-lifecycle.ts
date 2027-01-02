import { Logger } from '@nestjs/common';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { GetCommand, QueryCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import {
  ACADEMICS_EVENT_SOURCE,
  newOutboxItem,
  PORTAL_ACCESS_CHANGED_DETAIL_TYPE,
  signDetail,
  type OutboxItem,
  type PortalAccessChangedDetail,
} from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import { associationPortalItems } from './contacts/association-link';
import { contactLoginClears } from './contacts/contact-login';
import type { Enrollment } from '../common/entities/enrollment.entity';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * CORE-11.B01 (LC-13, LC-14; POL-05) — portal access follows the student.
 *
 * A transfer moves each linked guardian's access, and the student's own, to
 * the new school: the guardian link rows move with the transfer's write, and
 * one `PORTAL_ACCESS_CHANGED` outbox item per user tells identity to grant at
 * the new school and end at the old one.
 *
 * A withdrawal or graduation leaves read-only access for the POL-05 window,
 * then ends it: a `GUARDIAN_ACCESS_EXPIRY` item due when the window closes
 * re-checks the student and, if they are still gone from the school, drops
 * the links and has identity end the grants.
 */
export const PORTAL_ACCESS_CHANGED = 'PORTAL_ACCESS_CHANGED';
export const GUARDIAN_ACCESS_EXPIRY = 'GUARDIAN_ACCESS_EXPIRY';
/** POL-05 A — days of read-only access after a withdrawal or graduation. */
export const ACCESS_WINDOW_DAYS = 90;
/** Enrollment statuses that mean the student is still at the school. */
const STILL_ENROLLED = new Set(['pending', 'active', 'enrolled', 'provisional', 'suspended']);

export interface PortalAccessChangedPayload extends Record<string, unknown> {
  userId: string;
  studentId: string;
  role: 'Parent' | 'Student';
  fromSchoolId: string;
  toSchoolId?: string;
  /** Grant-only items: when the link was made, so identity can order it against an unlink. */
  linkedAt?: string;
}

export interface AccessExpiryPayload extends Record<string, unknown> {
  studentId: string;
  schoolId: string;
  reason: 'withdrawn' | 'graduated';
}

/** The portal users of a student: each linked guardian (Parent) and the student's own login (Student). */
export function portalUsers(student: Pick<Student, 'guardians' | 'portalUserId'>): Array<{ userId: string; role: 'Parent' | 'Student' }> {
  const guardians = [...new Set((student.guardians ?? []).map((g) => g.userId).filter((id): id is string => !!id))];
  return [
    ...guardians.map((userId) => ({ userId, role: 'Parent' as const })),
    ...(student.portalUserId ? [{ userId: student.portalUserId, role: 'Student' as const }] : []),
  ];
}

const outboxPut = (table: string, item: OutboxItem): TransactItem => ({
  Put: { TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' },
});

/** The transfer's extra writes: each guardian link row moves school, and one access-change item per portal user. */
export function transferAccessItems(
  table: string,
  tenantId: string,
  student: Pick<Student, 'studentId' | 'guardians' | 'portalUserId'>,
  fromSchoolId: string,
  toSchoolId: string,
  now: Date = new Date(),
  /** The guardians whose link rows exist; only those rows are moved. */
  withLinkRows?: ReadonlySet<string>,
): TransactItem[] {
  const users = portalUsers(student);
  const linkMoves: TransactItem[] = users.filter((u) => u.role === 'Parent' && (!withLinkRows || withLinkRows.has(u.userId))).map((u) => ({
    Update: {
      TableName: table,
      Key: { tenantId, entityKey: EntityKeyBuilder.guardianLink(u.userId, student.studentId) },
      UpdateExpression: 'SET schoolId = :to',
      ConditionExpression: 'attribute_exists(entityKey)',
      ExpressionAttributeValues: { ':to': toSchoolId },
    },
  }));
  const changes = users.map((u) => outboxPut(table, newOutboxItem<PortalAccessChangedPayload>(
    tenantId, PORTAL_ACCESS_CHANGED, { userId: u.userId, studentId: student.studentId, role: u.role, fromSchoolId, toSchoolId, linkedAt: now.toISOString() }, now,
  )));
  return [...linkMoves, ...changes];
}

/**
 * Lane H bug (link-guardian): a guardian linked to a child gets the Parent
 * grant for that child at the school. Sent as a `PortalAccessChanged` with
 * `toSchoolId === fromSchoolId`, which identity reads as grant-only, so the
 * existing event route carries it. Each child's grant is its own, so an
 * unlink later ends only that child's grant.
 */
export function guardianGrantItem(tenantId: string, userId: string, studentId: string, schoolId: string, now: Date = new Date()): OutboxItem<PortalAccessChangedPayload> {
  return newOutboxItem<PortalAccessChangedPayload>(
    tenantId, PORTAL_ACCESS_CHANGED, { userId, studentId, role: 'Parent', fromSchoolId: schoolId, toSchoolId: schoolId, linkedAt: now.toISOString() }, now,
  );
}

/** An expiry item due when the POL-05 window closes after `effectiveDate`. */
export function accessExpiryItem(tenantId: string, payload: AccessExpiryPayload, effectiveDate: string, now: Date = new Date()): OutboxItem<AccessExpiryPayload> {
  const item = newOutboxItem<AccessExpiryPayload>(tenantId, GUARDIAN_ACCESS_EXPIRY, payload, now);
  const start = Number.isFinite(Date.parse(effectiveDate)) ? new Date(effectiveDate) : now;
  const due = new Date(start.getTime() + ACCESS_WINDOW_DAYS * 86_400_000).toISOString();
  return { ...item, nextAttemptAt: due, gsi15sk: due };
}

function isChangePayload(p: unknown): p is PortalAccessChangedPayload {
  const v = p as Partial<PortalAccessChangedPayload> | null;
  return !!v && typeof v.userId === 'string' && !!v.userId && typeof v.studentId === 'string' && !!v.studentId
    && (v.role === 'Parent' || v.role === 'Student') && typeof v.fromSchoolId === 'string' && !!v.fromSchoolId;
}

function isExpiryPayload(p: unknown): p is AccessExpiryPayload {
  const v = p as Partial<AccessExpiryPayload> | null;
  return !!v && typeof v.studentId === 'string' && !!v.studentId && typeof v.schoolId === 'string' && !!v.schoolId;
}

/** Publishes a signed `PortalAccessChanged` event; any failure throws, so the outbox retries it. */
export class PortalAccessChangedPublisher {
  private readonly logger = new Logger(PortalAccessChangedPublisher.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private eventBridge?: EventBridgeClient,
  ) {}

  async handle(item: OutboxItem): Promise<PortalAccessChangedDetail | undefined> {
    if (!isChangePayload(item.payload)) {
      this.logger.error({ action: 'portal_access_changed.malformed', outboxKey: item.entityKey });
      return undefined;
    }
    const busName = this.env.EVENT_BUS_NAME;
    if (!busName) throw new Error('EVENT_BUS_NAME is not set');
    const p = item.payload;
    const grantOnly = p.toSchoolId === p.fromSchoolId;
    // A grant for a link that no longer exists is not sent.
    if (grantOnly && !(await this.linked(item.tenantId, p.userId, p.studentId))) {
      this.logger.log({ action: 'portal_access_changed.skipped', reason: 'link-gone' });
      return undefined;
    }
    const detail = signDetail(
      {
        eventType: PORTAL_ACCESS_CHANGED_DETAIL_TYPE,
        timestamp: new Date().toISOString(),
        tenantId: item.tenantId,
        userId: p.userId,
        studentId: p.studentId,
        role: p.role,
        fromSchoolId: p.fromSchoolId,
        ...(p.toSchoolId && { toSchoolId: p.toSchoolId }),
        ...(p.linkedAt && { linkedAt: p.linkedAt }),
        remainingLinkedStudentsAtFromSchool: p.role === 'Parent' && !grantOnly ? await this.remaining(item.tenantId, p.userId, p.fromSchoolId) : 0,
      },
      this.env.JOB_CONTEXT_KEY,
    ) as PortalAccessChangedDetail;
    this.eventBridge ??= new EventBridgeClient({});
    const out = await this.eventBridge.send(new PutEventsCommand({
      Entries: [{ Source: ACADEMICS_EVENT_SOURCE, DetailType: PORTAL_ACCESS_CHANGED_DETAIL_TYPE, Detail: JSON.stringify(detail), EventBusName: busName }],
    }));
    if (out.FailedEntryCount) throw new Error(`PortalAccessChanged not accepted: ${out.Entries?.[0]?.ErrorCode ?? 'unknown'}`);
    this.logger.log({ action: 'portal_access_changed.published', role: p.role, moved: !!p.toSchoolId });
    return detail;
  }

  private async linked(tenantId: string, userId: string, studentId: string): Promise<boolean> {
    const row = await this.ddb.getSystemClient().send(new GetCommand({
      TableName: this.ddb.getTableName(),
      Key: { tenantId, entityKey: EntityKeyBuilder.guardianLink(userId, studentId) },
      ConsistentRead: true,
    }));
    return !!row.Item;
  }

  private async remaining(tenantId: string, userId: string, schoolId: string): Promise<number> {
    let count = 0;
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.getSystemClient().send(new QueryCommand({
        TableName: this.ddb.getTableName(),
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        FilterExpression: 'schoolId = :s',
        ExpressionAttributeValues: { ':t': tenantId, ':p': EntityKeyBuilder.guardianLinkPrefix(userId), ':s': schoolId },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }));
      count += page.Items?.length ?? 0;
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return count;
  }
}

export type ExpiryOutcome = 'ended' | 'still-enrolled' | 'moved' | 'gone' | 'malformed';

/**
 * Runs when an expiry item falls due. If the student still has no current
 * enrollment at the school (they did not come back, there or at another
 * school), in one write: the
 * guardians' links to this student end (`userId` cleared, link rows
 * deleted) and an access-change item per portal user ends their grant at
 * the school. Otherwise nothing changes.
 */
export class AccessExpiryHandler {
  private readonly logger = new Logger(AccessExpiryHandler.name);

  constructor(private readonly ddb: DynamoDBClientService) {}

  async handle(item: OutboxItem, now: Date = new Date()): Promise<ExpiryOutcome> {
    if (!isExpiryPayload(item.payload)) {
      this.logger.error({ action: 'access_expiry.malformed', outboxKey: item.entityKey });
      return 'malformed';
    }
    const { studentId, schoolId } = item.payload;
    const client = this.ddb.getSystemClient();
    const student = await this.ddb.getItem<Student>(client, item.tenantId, EntityKeyBuilder.student(studentId), true);
    if (!student) return 'gone';
    // Back at another school (a re-enroll there): their access moved with them and the old grants already ended.
    if (student.primarySchoolId !== schoolId && STILL_ENROLLED.has(student.status)) {
      this.logger.log({ action: 'access_expiry.kept', reason: 'moved school' });
      return 'moved';
    }
    if (await this.stillEnrolled(item.tenantId, studentId, schoolId)) {
      this.logger.log({ action: 'access_expiry.kept', reason: 'still enrolled' });
      return 'still-enrolled';
    }
    const users = portalUsers(student);
    if (users.length === 0) return 'ended';

    const table = this.ddb.getTableName();
    const guardians: Guardian[] = (student.guardians ?? []).map((g) => {
      if (!g.userId) return g;
      const ended: Guardian = { ...g, hasPortalAccess: false };
      delete ended.userId;
      delete ended.linkStatus;
      return ended;
    });
    const at = now.toISOString();
    const loginClears = await contactLoginClears(this.ddb, client, table, item.tenantId, studentId, (student.guardians ?? []).filter((g) => g.userId), at);
    await this.ddb.transactWrite(client, [
      {
        Update: {
          TableName: table,
          Key: { tenantId: item.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
          UpdateExpression: 'SET guardians = :g, updatedAt = :at, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
          ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(#version) OR #version = :v)',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':g': guardians, ':at': at, ':by': 'system:access-expiry', ':zero': 0, ':inc': 1, ':v': student.version ?? 0 },
        },
      },
      ...users.filter((u) => u.role === 'Parent').map((u): TransactItem => ({
        Delete: { TableName: table, Key: { tenantId: item.tenantId, entityKey: EntityKeyBuilder.guardianLink(u.userId, studentId) } },
      })),
      ...users.map((u) => outboxPut(table, newOutboxItem<PortalAccessChangedPayload>(
        item.tenantId, PORTAL_ACCESS_CHANGED, { userId: u.userId, studentId, role: u.role, fromSchoolId: schoolId }, now,
      ))),
      ...(await associationPortalItems(this.ddb, client, table, item.tenantId, studentId, student.guardians, guardians, 'system:access-expiry', at)),
      ...loginClears,
    ]);
    this.logger.log({ action: 'access_expiry.ended', users: users.length });
    return 'ended';
  }

  private async stillEnrolled(tenantId: string, studentId: string, schoolId: string): Promise<boolean> {
    const client = this.ddb.getSystemClient();
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.queryGSI<Enrollment>(
        client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with',
        'tenantId = :tenantId AND schoolId = :schoolId', { ':tenantId': tenantId, ':schoolId': schoolId },
        undefined, 100, true, startKey,
      );
      if (page.items.some((e) => e.schoolId === schoolId && STILL_ENROLLED.has(e.status))) return true;
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);
    return false;
  }
}
