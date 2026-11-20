import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { CreateSiblingDismissalDto, SiblingDismissalListDto, SiblingDismissalResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

export interface SiblingDismissalEntity extends BaseEntity {
  entityType: 'SIBLING_DISMISSAL';
  schoolId: string;
  key: string;
  studentIds: string[];
  dismissedBy: string;
  dismissedAt: string;
}

function toDto(e: SiblingDismissalEntity): SiblingDismissalResponseDto {
  return { key: e.key, studentIds: e.studentIds, dismissedBy: e.dismissedBy, dismissedAt: e.dismissedAt };
}

/**
 * ACAD-6.B05 (#1261.5) — "not a family": a school's record that a sibling
 * suggestion (students who share a guardian) was reviewed and dismissed, with
 * who and when. Keyed by the sorted student ids, the key the Families tab
 * already uses, so dismissing the same suggestion twice keeps the first.
 */
@Injectable()
export class SiblingDismissalsService {
  private readonly logger = new Logger(SiblingDismissalsService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async dismiss(schoolId: string, dto: CreateSiblingDismissalDto, context: RequestContext): Promise<SiblingDismissalResponseDto> {
    const studentIds = [...new Set(dto.studentIds)].sort();
    if (studentIds.length < 2) {
      throw new BadRequestException({ code: 'SIBLING_DISMISSAL_NEEDS_TWO', message: 'A sibling suggestion names at least two different students', meta: { schoolId } });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const found = await this.dynamoDBClient.batchGetItems<Student>(client, studentIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    const atSchool = new Set(found.filter((s) => s.primarySchoolId === schoolId && !s.mergedIntoStudentId).map((s) => s.studentId));
    const missing = studentIds.filter((id) => !atSchool.has(id));
    if (missing.length) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Every student must be at this school', meta: { studentIds: missing } });
    }
    const key = studentIds.join(',');
    const entityKey = EntityKeyBuilder.siblingDismissal(schoolId, key);
    const now = new Date().toISOString();
    const entity: SiblingDismissalEntity = {
      tenantId: context.tenantId, entityKey, entityType: 'SIBLING_DISMISSAL', schoolId, key, studentIds,
      dismissedBy: context.userId, dismissedAt: now, createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    try {
      await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    } catch (err) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      const existing = await this.dynamoDBClient.getItem<SiblingDismissalEntity>(client, context.tenantId, entityKey);
      if (existing) return toDto(existing);
      throw err;
    }
    this.logger.log(`sibling suggestion dismissed: schoolId=${schoolId} students=${studentIds.length} by=${context.userId}`);
    return toDto(entity);
  }

  async list(schoolId: string, context: RequestContext): Promise<SiblingDismissalListDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<SiblingDismissalEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<SiblingDismissalEntity>(client, context.tenantId, `SIBLING_DISMISSAL#${schoolId}#`, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const items = rows.sort((a, b) => b.dismissedAt.localeCompare(a.dismissedAt)).map(toDto);
    return { items, total: items.length };
  }
}
