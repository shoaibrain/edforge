import { Logger } from '@nestjs/common';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  detailSignatureValid,
  IDENTITY_EVENT_SOURCE,
  JOB_CONTEXT_MAX_AGE_MS,
  normaliseEmail,
  recordCoreMetric,
  USER_EMAIL_CHANGED_DETAIL_TYPE,
  type UserEmailChangedDetail,
} from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { ContactEntity } from '../common/entities/contact.entity';
import type { FamilyEntity, FamilyMemberEntity } from '../common/entities/family.entity';
import { contactToPrimaryContact, contactUpdate, familyUpdate, lookupItems } from './contacts/contact-rows';
import type { Student } from '../common/entities/student.entity';

export interface UserEmailChangedEnvelope {
  source: string;
  'detail-type': string;
  detail: unknown;
}

export function isUserEmailChangedEvent(event: unknown): event is UserEmailChangedEnvelope {
  const e = event as UserEmailChangedEnvelope | null;
  return !!e && e.source === IDENTITY_EVENT_SOURCE && e['detail-type'] === USER_EMAIL_CHANGED_DETAIL_TYPE;
}

export type EmailChangeRefusal = 'malformed' | 'no-key' | 'tampered' | 'expired';

/** A `UserEmailChanged` detail academics may act on: well formed, signed with the shared job key, fresh. */
export function verifyUserEmailChanged(
  detail: unknown,
  key: string | undefined,
  now: Date = new Date(),
): { ok: true; detail: UserEmailChangedDetail } | { ok: false; reason: EmailChangeRefusal } {
  const d = detail as Partial<UserEmailChangedDetail> | null;
  if (!d || d.eventType !== USER_EMAIL_CHANGED_DETAIL_TYPE || !d.tenantId || !d.userId || !d.email || typeof d.timestamp !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (!key) return { ok: false, reason: 'no-key' };
  if (!detailSignatureValid(d as Record<string, unknown>, key)) return { ok: false, reason: 'tampered' };
  const age = now.getTime() - Date.parse(d.timestamp);
  if (!Number.isFinite(age) || age < -60_000 || age > JOB_CONTEXT_MAX_AGE_MS) return { ok: false, reason: 'expired' };
  return { ok: true, detail: d as UserEmailChangedDetail };
}

export const EMAIL_SYNC_ACTOR = 'system:email-sync';

/**
 * CORE-13.B08 (DATA-13) — the guardian copies of a user whose sign-in email
 * changed: every student the user is linked to (GUARDIAN_LINK rows) gets the
 * new email on the guardian entries carrying that user id. Each write is
 * conditioned on the student's version; a lost race throws and the event is
 * retried.
 */
export class GuardianEmailSync {
  private readonly logger = new Logger(GuardianEmailSync.name);

  constructor(private readonly ddb: DynamoDBClientService, private readonly env: NodeJS.ProcessEnv = process.env) {}

  async handle(event: UserEmailChangedEnvelope): Promise<'refused' | { students: number }> {
    const verified = verifyUserEmailChanged(event.detail, this.env.JOB_CONTEXT_KEY);
    if (verified.ok === false) {
      if (verified.reason === 'no-key') throw new Error('JOB_CONTEXT_KEY is not set');
      this.logger.warn({ action: 'guardian_email_sync.refused', reason: verified.reason });
      recordCoreMetric('AcademicsEventRefused', { service: 'academics', event: USER_EMAIL_CHANGED_DETAIL_TYPE, reason: verified.reason });
      return 'refused';
    }
    const { tenantId, userId } = verified.detail;
    const email = normaliseEmail(verified.detail.email);
    const client = this.ddb.getSystemClient();
    let students = 0;
    const contactIds = new Set<string>();
    const linked = await this.linkedStudentIds(tenantId, userId);
    for (const studentId of linked) {
      const student = await this.ddb.getItem<Student>(client, tenantId, EntityKeyBuilder.student(studentId), true);
      if (!student) continue;
      let changed = false;
      const guardians = (student.guardians ?? []).map((g) => {
        if (g.userId === userId && g.contactId) contactIds.add(g.contactId);
        if (g.userId !== userId || normaliseEmail(g.email) === email) return g;
        changed = true;
        return { ...g, email };
      });
      if (!changed) continue;
      await this.ddb.updateItem(
        client, tenantId, EntityKeyBuilder.student(studentId),
        'SET guardians = :g, updatedAt = :at, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
        { ':g': guardians, ':at': new Date().toISOString(), ':by': EMAIL_SYNC_ACTOR, ':zero': 0, ':inc': 1, ':v': student.version ?? 0 },
        'attribute_exists(entityKey) AND (attribute_not_exists(#version) OR #version = :v)',
        { '#version': 'version' },
      );
      students++;
    }
    const contacts = await this.syncContacts(client, tenantId, [...contactIds], email, linked);
    this.logger.log({ action: 'guardian_email_sync.done', students, contacts });
    return { students };
  }

  /** #1625 — the Contact rows of the user carry the new email, with their email lookup moved; conditioned on the version read. */
  private async syncContacts(client: ReturnType<DynamoDBClientService['getSystemClient']>, tenantId: string, contactIds: string[], email: string, studentIds: string[]): Promise<number> {
    let synced = 0;
    for (const contactId of contactIds) {
      const contact = await this.ddb.getItem<ContactEntity>(client, tenantId, EntityKeyBuilder.contact(contactId), true);
      if (!contact || contact.isActive === false || normaliseEmail(contact.email) === email) continue;
      const context = { tenantId, userId: EMAIL_SYNC_ACTOR } as RequestContext;
      const now = new Date().toISOString();
      const table = this.ddb.getTableName();
      await this.ddb.transactWrite(client, [
        contactUpdate(table, context, contact, { set: { email }, remove: [] }, now),
        ...lookupItems(table, context, contactId, contact, { ...contact, email }, now),
        ...(await this.familiesPaidBy(client, tenantId, contactId, studentIds)).map((family) =>
          familyUpdate(table, context, family, { primaryContact: contactToPrimaryContact({ ...contact, email }) }, now, { payerContactId: contactId })),
      ]);
      synced++;
    }
    return synced;
  }

  private async familiesPaidBy(client: ReturnType<DynamoDBClientService['getSystemClient']>, tenantId: string, contactId: string, studentIds: string[]): Promise<FamilyEntity[]> {
    const familyIds = new Set<string>();
    for (const studentId of studentIds) {
      const page = await this.ddb.queryGSI<FamilyMemberEntity>(client, 'GSI2', studentId, 'FAMILY#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': tenantId });
      page.items.forEach((m) => familyIds.add(m.familyId));
    }
    const families: FamilyEntity[] = [];
    for (const familyId of familyIds) {
      const family = await this.ddb.getItem<FamilyEntity>(client, tenantId, EntityKeyBuilder.family(familyId), true);
      if (family && family.isActive !== false && family.payerContactId === contactId) families.push(family);
    }
    return families;
  }

  private async linkedStudentIds(tenantId: string, userId: string): Promise<string[]> {
    const ids: string[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.getSystemClient().send(new QueryCommand({
        TableName: this.ddb.getTableName(),
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': tenantId, ':p': EntityKeyBuilder.guardianLinkPrefix(userId) },
        ProjectionExpression: 'studentId',
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }));
      for (const row of page.Items ?? []) if (row.studentId) ids.push(row.studentId as string);
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return ids;
  }
}
