import { Logger } from '@nestjs/common';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, newOutboxItem, zonedMidnightUtc, type OutboxItem } from '@app/common-utils';
import { DOCUMENT_TYPE_CATALOG, type DocumentActorRole, type DocumentTypeId, type DocumentTypeRule } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { StaffResponse } from '../common/services/identity-client.service';
import type { SystemMessagesService } from '../messaging/system/system-messages.service';

export const PAPER_EXPIRY_WARNING = 'PAPER_EXPIRY_WARNING';
export const PAPER_EXPIRY_SOURCE = 'record_documents.expiry_warning';
/** Days before the end date that each warning goes out, earliest first. */
export const PAPER_WARNING_STAGES = [60, 30] as const;
export type PaperWarningStage = (typeof PAPER_WARNING_STAGES)[number];
/** The warning lands at this hour of its day, on the school's clock. */
export const PAPER_WARNING_LOCAL_HOUR = 8;
/** A warning already due when the paper is added waits this long, so the upload can finish first. */
export const PAPER_WARNING_GRACE_MS = 15 * 60_000;

export interface PaperOnFile {
  schoolId: string;
  ownerType: string;
  ownerId: string;
  documentId: string;
  documentType: string;
  expiresOn: string;
  /**
   * Staff who managed this kind at the school when the paper was added. Used
   * only when identity's staff rows can't be read at send time.
   */
  managerStaffIds: string[];
}

export interface PaperExpiryPayload extends PaperOnFile, Record<string, unknown> {
  stage: PaperWarningStage;
  dueAt: string;
}

/** The owner's own party key, for owner types that are people. A new owner type joins here when it has one. */
const OWNER_PARTY: Record<string, ((ownerId: string) => string) | undefined> = {
  staff: (ownerId) => `staff:${ownerId}`,
};

/** Identity's staff role, as the school role the document catalog names (identity's role-mapper). */
const STAFF_ROLE_TO_ACTOR: Record<string, DocumentActorRole> = {
  principal: 'Principal',
  vice_principal: 'VicePrincipal',
  teacher: 'Teacher',
  substitute: 'Teacher',
  counselor: 'Counselor',
  nurse: 'Nurse',
};

const KIND_LABEL: Partial<Record<DocumentTypeId, string>> = {
  staff_id_copy: 'ID copy',
  school_registration: 'school registration',
};
export const kindLabel = (documentType: string): string => KIND_LABEL[documentType as DocumentTypeId] ?? documentType.replace(/_/g, ' ');

const rule = (documentType: string): DocumentTypeRule | undefined => (DOCUMENT_TYPE_CATALOG as Record<string, DocumentTypeRule>)[documentType];

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

type StaffRoleRow = Pick<StaffResponse, 'staffId' | 'role' | 'employmentStatus' | 'primarySchoolId' | 'schoolAssignments'>;

/** Active staff of the school whose role there may upload this kind (the catalog's `upload` list). */
export function paperManagers(documentType: string, schoolId: string, staff: StaffRoleRow[]): string[] {
  const upload = rule(documentType)?.upload ?? [];
  return staff
    .filter((s) => s.employmentStatus === 'active')
    .filter((s) => {
      const here = (s.schoolAssignments ?? []).find((a) => a.schoolId === schoolId)?.role ?? (s.primarySchoolId === schoolId ? s.role : undefined);
      const actor = here ? STAFF_ROLE_TO_ACTOR[here] : undefined;
      return !!actor && upload.includes(actor);
    })
    .map((s) => s.staffId);
}

/**
 * The warnings for a paper with an end date, on the school's clock: one 60 and
 * one 30 days before. A paper already inside 30 days gets the 30-day warning
 * alone; inside 60, the 60-day one goes out now and the 30-day one on its day;
 * an expired paper gets none (the expiring list shows it).
 */
export function paperExpiryItems(
  tenantId: string,
  doc: PaperOnFile,
  today: string,
  timeZone: string | null | undefined,
  now: Date = new Date(),
): OutboxItem<PaperExpiryPayload>[] {
  if (!rule(doc.documentType)?.expires || doc.expiresOn < today) return [];
  const last = PAPER_WARNING_STAGES[PAPER_WARNING_STAGES.length - 1];
  const earliest = now.getTime() + PAPER_WARNING_GRACE_MS;
  return PAPER_WARNING_STAGES
    .filter((stage) => stage === last || today < addDays(doc.expiresOn, -PAPER_WARNING_STAGES[PAPER_WARNING_STAGES.indexOf(stage) + 1]))
    .map((stage) => {
      const due = Date.parse(zonedMidnightUtc(addDays(doc.expiresOn, -stage), timeZone)) + PAPER_WARNING_LOCAL_HOUR * 3_600_000;
      const dueAt = new Date(Math.max(due, earliest)).toISOString();
      const item = newOutboxItem<PaperExpiryPayload>(tenantId, PAPER_EXPIRY_WARNING, { ...doc, stage, dueAt }, now, `paper-expiry:${doc.documentId}:${doc.expiresOn}:${stage}`);
      return { ...item, nextAttemptAt: dueAt, gsi15sk: dueAt };
    });
}

/** The tenant's staff rows as they stand now, role fields only. */
export type StaffRolesRead = (tenantId: string) => Promise<StaffRoleRow[]>;

/** The fields read from each staff row: roles only, never names or contacts. */
export const STAFF_ROLE_PROJECTION = 'staffId, #r, employmentStatus, primarySchoolId, schoolAssignments';

/**
 * Reads identity's staff rows on the tenant's partition (main table, no index)
 * through a session tagged with the outbox item's tenant, so IAM holds the
 * read to that tenant (`applyAcademicsIdentityStaffReadGrant`).
 */
export function identityStaffRoles(ddb: Pick<DynamoDBClientService, 'getClientForJob'>): StaffRolesRead {
  return async (tenantId) => {
    const client = await ddb.getClientForJob(tenantId);
    const rows: StaffRoleRow[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await client.send(new QueryCommand({
        TableName: process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        FilterExpression: 'entityType = :e',
        ProjectionExpression: STAFF_ROLE_PROJECTION,
        ExpressionAttributeNames: { '#r': 'role' },
        ExpressionAttributeValues: { ':t': tenantId, ':p': 'STAFF#', ':e': 'STAFF' },
        ExclusiveStartKey: start,
      }));
      rows.push(...((out.Items ?? []) as StaffRoleRow[]));
      start = out.LastEvaluatedKey;
    } while (start);
    return rows;
  };
}

interface StoredPaper {
  documentId: string;
  documentType: string;
  schoolId: string;
  expiresOn?: string;
  status: string;
  isActive?: boolean;
  createdAt: string;
}

const onFile = (d: StoredPaper) => d.isActive !== false && (d.status === 'ready' || d.status === 'scanning');

/**
 * #2388 — warns the person a paper belongs to and the staff who manage that
 * kind on the day it is sent (so a principal who started after the paper was
 * added is warned too), 60 and 30 days before it runs out, judged from the
 * paper as it stands then: one removed, never uploaded, refused by the scan, given another end
 * date (the new date has its own items) or replaced by a newer paper of the
 * same kind gets nothing. One in-app message per paper, date and stage (the
 * messaging dedupe key), so a retry never sends twice. The message names the
 * kind and the date only, never the paper's number.
 */
export class PaperExpiryWarningHandler {
  private readonly logger = new Logger(PaperExpiryWarningHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem' | 'query' | 'getClientForJob'>,
    private readonly messages: Pick<SystemMessagesService, 'send'>,
    private readonly now: () => Date = () => new Date(),
    private readonly staffRoles: StaffRolesRead = identityStaffRoles(ddb),
  ) {}

  /** Who manages the kind at the school today; the ids kept at add time only when that read fails. */
  private async managers(tenantId: string, p: Partial<PaperExpiryPayload> & { documentType: string; schoolId: string }): Promise<string[]> {
    try {
      return paperManagers(p.documentType, p.schoolId, await this.staffRoles(tenantId));
    } catch (error) {
      this.logger.warn({ action: 'record_documents.expiry_warning.managers_fallback', documentId: p.documentId, error: (error as Error).name });
      return p.managerStaffIds ?? [];
    }
  }

  async handle(item: OutboxItem): Promise<'warned' | 'skipped'> {
    const p = item.payload as Partial<PaperExpiryPayload>;
    if (!p.schoolId || !p.ownerType || !p.ownerId || !p.documentId || !p.documentType || !p.expiresOn || !p.stage || !p.dueAt) {
      this.logger.error({ action: 'record_documents.expiry_warning.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    if (Date.parse(p.dueAt) > this.now().getTime()) throw new Error(`due at ${p.dueAt}, not yet`);
    if (!(await academicFlagOn('acadPaperExpiryWarnings', item.tenantId))) return 'skipped';
    const client = this.ddb.getSystemClient();
    const prefix = `RECORD_DOCUMENT#${p.ownerType}#${p.ownerId}#`;
    const doc = await this.ddb.getItem<StoredPaper>(client, item.tenantId, `${prefix}${p.documentId}`);
    const skip = (reason: string) => {
      this.logger.log({ action: 'record_documents.expiry_warning.skipped', documentId: p.documentId, stage: p.stage, reason });
      return 'skipped' as const;
    };
    if (!doc || !onFile(doc) || doc.schoolId !== p.schoolId) return skip('not_on_file');
    if (doc.expiresOn !== p.expiresOn) return skip('end_date_changed');
    const same = await this.ddb.query<StoredPaper>(client, item.tenantId, prefix);
    const replaced = same.items.some((d) => d.documentId !== doc.documentId && d.documentType === doc.documentType && d.schoolId === doc.schoolId && onFile(d) && d.createdAt > doc.createdAt);
    if (replaced) return skip('replaced');
    const owner = OWNER_PARTY[p.ownerType]?.(p.ownerId);
    const recipients = [...new Set([...(owner ? [owner] : []), ...(await this.managers(item.tenantId, p as PaperExpiryPayload)).map((id) => `staff:${id}`)])];
    if (recipients.length === 0) return skip('no_recipients');
    const label = kindLabel(p.documentType);
    const sent = await this.messages.send({ tenantId: item.tenantId }, {
      schoolId: p.schoolId,
      source: PAPER_EXPIRY_SOURCE,
      dedupeKey: `${p.documentId}:${p.expiresOn}:${p.stage}`,
      category: 'reminder',
      recipients,
      title: `A ${label} runs out on ${p.expiresOn}`.slice(0, 120),
      body: `The ${label} on file runs out on ${p.expiresOn}, in ${p.stage} days or less. Add the renewed paper before then.`,
      ...(p.ownerType === 'staff' && { link: `/staff/${p.ownerId}` }),
      channels: ['in_app'],
    });
    this.logger.log({ action: 'record_documents.expiry_warning.sent', documentId: p.documentId, stage: p.stage, status: sent.status });
    return 'warned';
  }
}
