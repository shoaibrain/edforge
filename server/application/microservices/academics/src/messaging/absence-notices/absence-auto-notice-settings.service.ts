import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { ABSENCE_AUTO_NOTICE_DEFAULT_SEND_AT, type AbsenceAutoNoticeDto, type UpdateAbsenceAutoNoticeDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import { AcademicAuditService } from '../../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../../common/entities/base.entity';
import { conditionFailedAt } from '../messaging-common';
import { absenceAutoNoticeOn, type AbsenceAutoNoticeEntity } from './absence-auto-notice';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** #2498 — the school's choice to tell families of an absence automatically, and when. */
@Injectable()
export class AbsenceAutoNoticeSettingsService {
  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
  ) {}

  async get(schoolId: string, context: RequestContext): Promise<AbsenceAutoNoticeDto> {
    await this.dataScope.resolveScope(context.userId, schoolId, context);
    const available = await absenceAutoNoticeOn(context.tenantId);
    if (!available) return toDto(schoolId, false, null);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    return toDto(schoolId, true, await this.ddb.getItem<AbsenceAutoNoticeEntity>(client, context.tenantId, EntityKeyBuilder.absenceAutoNotice(schoolId)));
  }

  async update(schoolId: string, dto: UpdateAbsenceAutoNoticeDto, context: RequestContext): Promise<AbsenceAutoNoticeDto> {
    if (!(await absenceAutoNoticeOn(context.tenantId))) {
      throw new NotFoundException({ code: 'ABSENCE_AUTO_NOTICE_DISABLED', message: 'Telling families of an absence automatically is not turned on for this tenant' });
    }
    await this.dataScope.resolveScope(context.userId, schoolId, context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const existing = await this.ddb.getItem<AbsenceAutoNoticeEntity>(client, context.tenantId, EntityKeyBuilder.absenceAutoNotice(schoolId));
    const now = new Date().toISOString();
    const row: AbsenceAutoNoticeEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.absenceAutoNotice(schoolId),
      entityType: 'ABSENCE_AUTO_NOTICE',
      schoolId,
      enabled: dto.enabled,
      sendAt: dto.sendAt,
      createdAt: existing?.createdAt ?? now, createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now, updatedBy: context.userId, version: (existing?.version ?? 0) + 1,
    };
    const table = this.ddb.getTableName();
    const put: TransactItem = existing
      ? { Put: { TableName: table, Item: row, ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': existing.version } } }
      : { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } };
    try {
      await this.audit.commit(client, context, [put], [{
        schoolId,
        action: 'ABSENCE_AUTO_NOTICE_UPDATED',
        target: { type: 'AbsenceAutoNotice', id: schoolId },
        before: { enabled: existing?.enabled ?? false, sendAt: existing?.sendAt ?? ABSENCE_AUTO_NOTICE_DEFAULT_SEND_AT },
        after: { enabled: dto.enabled, sendAt: dto.sendAt },
      }]);
    } catch (error) {
      if (conditionFailedAt(error, 0)) {
        throw new ConflictException({ code: 'ABSENCE_AUTO_NOTICE_CHANGED', message: 'The setting changed while you were editing; reload and try again', meta: { schoolId } });
      }
      throw error;
    }
    return toDto(schoolId, true, row);
  }
}

function toDto(schoolId: string, available: boolean, row: AbsenceAutoNoticeEntity | null): AbsenceAutoNoticeDto {
  return {
    schoolId,
    available,
    enabled: available && row?.enabled === true,
    sendAt: row?.sendAt ?? ABSENCE_AUTO_NOTICE_DEFAULT_SEND_AT,
    ...(row && { updatedAt: row.updatedAt, updatedBy: row.updatedBy }),
  };
}
