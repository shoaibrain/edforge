/**
 * The alert for a boarder marked absent with no leave: a staff inbox row for
 * each person, the message row the push sender reads, and the device fan-out.
 * The wardens' alert is written with the roll call; the principal, vice
 * principal and school admins are found in identity by the worker, which an
 * API request is not allowed to do.
 */
import { Logger } from '@nestjs/common';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { MessagingQueue, fanoutItem, fanoutTransactPut, isPartyKey } from '../messaging/delivery/message-delivery';
import { sendIdFor } from '../messaging/messaging-common';
import { tenantAdminParties, type AdminPartiesRead } from '../messaging/system/admin-parties';
import type { MessageInboxEntity } from '../messaging/staff-messages.service';
import { SYSTEM_MESSAGE_RETENTION_DAYS, type SystemMessageEntity } from '../messaging/system/system-messages.service';
import { identityStaffRoles, type StaffRolesRead } from '../record-documents/paper-expiry-warning';

export const RESIDENTIAL_ABSENT_LEADERS = 'RESIDENTIAL_ABSENT_LEADERS';
export const ABSENCE_ALERT_LINK = '/people/residence/night-attendance';
const STALE_MS = 6 * 3_600_000;
const LEADER_ROLES = new Set(['principal', 'vice_principal']);
/** Keeps the alert inside one transaction. */
const MAX_STAFF = 90;

export interface AbsenceAlert {
  schoolId: string;
  sendId: string;
  subject: string;
  body: string;
  at: string;
  by: string;
}

export interface AbsentLeadersPayload extends Record<string, unknown> {
  schoolId: string;
  alertKey: string;
  subject: string;
  body: string;
  at: string;
  by: string;
  /** Already told with the roll call. */
  toldStaffIds: string[];
}

export const absentLeadersItem = (tenantId: string, payload: AbsentLeadersPayload, now: Date = new Date()): OutboxItem<AbsentLeadersPayload> =>
  newOutboxItem<AbsentLeadersPayload>(tenantId, RESIDENTIAL_ABSENT_LEADERS, payload, now, `absent-leaders:${payload.alertKey}`);

const messageRow = (tenantId: string, alert: AbsenceAlert, sendId: string, channels: SystemMessageEntity['channels'], recipientCount: number): SystemMessageEntity => ({
  tenantId, entityKey: EntityKeyBuilder.systemMessage(alert.schoolId, sendId), entityType: 'SYS_MSG', schoolId: alert.schoolId, sendId,
  source: 'residential.roll_call_absent', category: 'attendance', title: alert.subject, body: alert.body, link: ABSENCE_ALERT_LINK,
  channels, recipientCount, createdAt: alert.at,
  safetyAlert: true, timeCritical: true, staleAfter: new Date(Date.parse(alert.at) + STALE_MS).toISOString(),
  ttl: Math.floor(Date.parse(alert.at) / 1000) + SYSTEM_MESSAGE_RETENTION_DAYS * 86_400,
});

const put = (table: string, Item: object) => ({ Put: { TableName: table, Item, ConditionExpression: 'attribute_not_exists(entityKey)' } });

/** One message row with its fan-out, or nothing when there is nobody to reach. */
function sendPuts(table: string, tenantId: string, alert: AbsenceAlert, sendId: string, parties: string[], channels: SystemMessageEntity['channels']) {
  if (!parties.length) return { fanout: undefined, items: [] };
  const fanout = fanoutItem(tenantId, { schoolId: alert.schoolId, sendRef: `send:${sendId}`, recipients: parties, channels }, new Date(alert.at));
  return { fanout, items: [put(table, messageRow(tenantId, alert, sendId, channels, parties.length)), fanoutTransactPut(table, fanout)] };
}

/** The puts that tell these staff, and the fan-out to dispatch once they are committed. */
export function absenceAlertItems(table: string, tenantId: string, alert: AbsenceAlert, staffIds: string[]) {
  const { schoolId, sendId, subject, body, at, by } = alert;
  const inbox: MessageInboxEntity[] = staffIds.map((staffId) => ({
    tenantId, entityKey: EntityKeyBuilder.messageInbox(schoolId, staffId, at, sendId), entityType: 'MESSAGE_INBOX',
    staffId, sendId, schoolId, subject, body, sectionIds: [], sentAt: at, sentBy: by,
    createdAt: at, createdBy: by, updatedAt: at, updatedBy: by, version: 1,
  }) as MessageInboxEntity);
  const sent = sendPuts(table, tenantId, alert, sendId, staffIds.map((id) => `staff:${id}`).filter(isPartyKey), ['push']);
  return { fanout: sent.fanout, items: [...inbox.map((row) => put(table, row)), ...sent.items] };
}

export class ResidentialAbsentLeadersHandler {
  private readonly logger = new Logger(ResidentialAbsentLeadersHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getClientForJob' | 'getTableName' | 'transactWrite'>,
    private readonly queue: Pick<MessagingQueue, 'dispatch'> = new MessagingQueue(),
    private readonly staffRoles: StaffRolesRead = identityStaffRoles(ddb),
    private readonly admins: AdminPartiesRead = tenantAdminParties(ddb),
  ) {}

  async handle(item: OutboxItem): Promise<'told' | 'skipped'> {
    const p = item.payload as Partial<AbsentLeadersPayload>;
    if (!p.schoolId || !p.alertKey || !p.subject || !p.body || !p.at || !p.by) {
      this.logger.error({ action: 'residential.absent_leaders.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    const told = new Set((p.toldStaffIds ?? []).map((id) => `staff:${id}`));
    const parties = [...new Set([...(await this.posts(item.tenantId, p.schoolId)), ...(await this.admins(item.tenantId))])]
      .filter((party) => !told.has(party) && isPartyKey(party))
      .slice(0, MAX_STAFF);
    if (!parties.length) {
      this.logger.warn({ action: 'residential.absent_leaders.none_to_add', schoolId: p.schoolId });
      return 'skipped';
    }
    const alert = { schoolId: p.schoolId, sendId: sendIdFor(item.tenantId, p.schoolId, 'roll-call-absent-leaders', p.alertKey), subject: p.subject, body: p.body, at: p.at, by: p.by };
    const staff = absenceAlertItems(this.ddb.getTableName(), item.tenantId, alert, parties.filter((x) => x.startsWith('staff:')).map((x) => x.slice('staff:'.length)));
    // An account has no staff inbox, so its copy goes to the school message inbox.
    const accounts = sendPuts(this.ddb.getTableName(), item.tenantId, alert, sendIdFor(item.tenantId, p.schoolId, 'roll-call-absent-admins', p.alertKey),
      parties.filter((x) => x.startsWith('user:')), ['in_app', 'push']);
    try {
      await this.ddb.transactWrite(this.ddb.getSystemClient(), [...staff.items, ...accounts.items]);
    } catch (err) {
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      if (reasons?.some((r) => r?.Code === 'ConditionalCheckFailed')) return 'skipped';
      throw err;
    }
    for (const fanout of [staff.fanout, accounts.fanout]) if (fanout) await this.queue.dispatch(fanout);
    this.logger.log({ action: 'residential.absent_leaders.told', schoolId: p.schoolId, told: parties.length });
    return 'told';
  }

  /** The school's principal and vice principal. */
  private async posts(tenantId: string, schoolId: string): Promise<string[]> {
    return (await this.staffRoles(tenantId))
      .filter((s) => s.employmentStatus === 'active')
      .filter((s) => LEADER_ROLES.has(s.schoolAssignments?.find((a) => a.schoolId === schoolId)?.role ?? (s.primarySchoolId === schoolId ? s.role : '') ?? ''))
      .map((s) => `staff:${s.staffId}`);
  }
}
