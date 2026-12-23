import { Injectable, Logger } from '@nestjs/common';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../../common/services/tenant-metadata-reader.service';
import { SchoolCalendarService } from '../../common/services/school-calendar.service';
import { resolveArchetypeOrDegrade } from '../../common/services/resolve-archetype';
import { AcademicsOutbox } from '../../common/services/academics-outbox';
import { AttendancePolicyResolverService } from '../../attendance/attendance-policy-resolver.service';
import { EntityKeyBuilder, type RequestContext } from '../../common/entities/base.entity';
import { formatAbsenceDate } from '../messaging-common';
import { absenceAutoNoticeItem, absenceAutoNoticeOn, sendInstant, type AbsenceAutoNoticeEntity } from './absence-auto-notice';

export interface AttendanceSaved {
  schoolId: string;
  /** The day the marks are for; omitted means today (a scan). */
  date?: string;
  studentIds: readonly string[];
}

/**
 * #2498 — after a register save, queues the absence notice for the school's
 * send time. It writes one outbox item and never fails or slows the save: the
 * item holds ids only, and the marks are read again when it is delivered. Only
 * today's register tells families; a back-filled day sends nothing.
 */
@Injectable()
export class AbsenceNoticeScheduler {
  private readonly logger = new Logger(AbsenceNoticeScheduler.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
    private readonly policy: AttendancePolicyResolverService,
    private readonly tenantMetadata: TenantMetadataReaderService,
  ) {}

  /** Replaced in tests. */
  outbox?: Pick<AcademicsOutbox, 'dispatch'>;

  async afterSave(saved: AttendanceSaved, context: RequestContext, now: Date = new Date()): Promise<'queued' | 'already-queued' | 'off'> {
    try {
      const studentIds = [...new Set(saved.studentIds)].filter(Boolean);
      if (!studentIds.length || !(await absenceAutoNoticeOn(context.tenantId))) return 'off';
      const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
      const settings = await this.ddb.getItem<AbsenceAutoNoticeEntity>(client, context.tenantId, EntityKeyBuilder.absenceAutoNotice(saved.schoolId));
      if (settings?.enabled !== true) return 'off';
      const timeZone = await this.identity.getTenantTimezone(context);
      const date = saved.date ?? localIsoDate(timeZone, now);
      if (date !== localIsoDate(timeZone, now)) return 'off';

      const [schoolWeek, mode, archetype] = await Promise.all([
        new SchoolCalendarService(this.identity, this.tenantMetadata).schoolWeek(saved.schoolId, context.tenantId, context),
        this.policy.resolveEffectivePolicy(saved.schoolId, context).then((p) => p.effectiveMode).catch(() => undefined),
        resolveArchetypeOrDegrade(this.tenantMetadata, context.tenantId, this.logger, 'absence notice date falls back to ISO'),
      ]);
      const item = absenceAutoNoticeItem(context.tenantId, {
        schoolId: saved.schoolId, date, sendAt: sendInstant(date, settings.sendAt, timeZone),
        displayDate: formatAbsenceDate(date, archetype), studentIds: [...studentIds].sort(), schoolWeek,
        ...(mode && { mode }),
      }, now);
      try {
        await client.send(new PutCommand({ TableName: this.ddb.getTableName(), Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' }));
      } catch (err) {
        if ((err as { name?: string } | null)?.name === 'ConditionalCheckFailedException') return 'already-queued';
        throw err;
      }
      if (Date.parse(item.nextAttemptAt) <= now.getTime()) await (this.outbox ??= new AcademicsOutbox(this.ddb)).dispatch(item);
      return 'queued';
    } catch (err) {
      this.logger.warn({ action: 'absence.auto_notice.schedule_failed', schoolId: saved.schoolId, error: err instanceof Error ? err.message : 'unknown' });
      return 'off';
    }
  }
}
