import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type {
  CreateLearningStandardEquivalenceDto,
  LearningStandardEquivalenceListDto,
  LearningStandardEquivalenceResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import { LearningStandardsService, type LearningStandardEntity } from './learning-standards.service';
import { assertStandardsOn, type TransactItem } from './standards-common';

export interface LearningStandardEquivalenceEntity extends BaseEntity {
  entityType: 'LEARNING_STANDARD_EQUIVALENCE';
  schoolId: string;
  sourceLearningStandardId: string;
  targetLearningStandardId: string;
  targetContentStandardId: string;
  targetLearningStandardItemCode: string;
  learningStandardEquivalenceStrengthDescriptor?: LearningStandardEquivalenceResponseDto['learningStandardEquivalenceStrengthDescriptor'];
  learningStandardEquivalenceStrengthDescription?: string;
  effectiveDate?: string;
}

function dto(e: LearningStandardEquivalenceEntity): LearningStandardEquivalenceResponseDto {
  return {
    sourceLearningStandardId: e.sourceLearningStandardId,
    targetLearningStandardId: e.targetLearningStandardId,
    targetContentStandardId: e.targetContentStandardId,
    targetLearningStandardItemCode: e.targetLearningStandardItemCode,
    ...(e.learningStandardEquivalenceStrengthDescriptor && { learningStandardEquivalenceStrengthDescriptor: e.learningStandardEquivalenceStrengthDescriptor }),
    ...(e.learningStandardEquivalenceStrengthDescription && { learningStandardEquivalenceStrengthDescription: e.learningStandardEquivalenceStrengthDescription }),
    ...(e.effectiveDate && { effectiveDate: e.effectiveDate }),
    createdAt: e.createdAt,
    createdBy: e.createdBy,
  };
}

/**
 * ACAD-8.B07 (#1255.7) — crosswalks between standards of two of a school's
 * frameworks (Ed-Fi LearningStandardEquivalenceAssociation). One association
 * is two rows, one per side, written in one transaction with the audit row,
 * so either standard lists it. Writes stay off until `acadStandards` is on.
 */
@Injectable()
export class StandardEquivalencesService {
  private readonly logger = new Logger(StandardEquivalencesService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly learningStandards: LearningStandardsService,
  ) {}

  async list(schoolId: string, id: string, context: RequestContext): Promise<LearningStandardEquivalenceListDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.learningStandards.load(client, schoolId, id, context);
    const rows = await queryEveryPage<LearningStandardEquivalenceEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<LearningStandardEquivalenceEntity>(client, context.tenantId, EntityKeyBuilder.learningStandardEquivalencePrefix(schoolId, id), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return { items: rows.sort((a, b) => a.targetLearningStandardItemCode.localeCompare(b.targetLearningStandardItemCode, undefined, { numeric: true })).map(dto) };
  }

  async create(schoolId: string, id: string, body: CreateLearningStandardEquivalenceDto, context: RequestContext): Promise<LearningStandardEquivalenceResponseDto> {
    await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [source, target] = await this.pair(client, schoolId, id, body.targetLearningStandardId, context);
    if (source.contentStandardId === target.contentStandardId) {
      throw new BadRequestException({ code: 'EQUIVALENCE_SAME_FRAMEWORK', message: 'A crosswalk links standards of two different frameworks', meta: { contentStandardId: source.contentStandardId } });
    }
    const now = new Date().toISOString();
    const side = (from: LearningStandardEntity, to: LearningStandardEntity): LearningStandardEquivalenceEntity => ({
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.learningStandardEquivalence(schoolId, from.learningStandardId, to.learningStandardId),
      entityType: 'LEARNING_STANDARD_EQUIVALENCE',
      schoolId,
      sourceLearningStandardId: from.learningStandardId,
      targetLearningStandardId: to.learningStandardId,
      targetContentStandardId: to.contentStandardId,
      targetLearningStandardItemCode: to.learningStandardItemCode,
      ...(body.learningStandardEquivalenceStrengthDescriptor && { learningStandardEquivalenceStrengthDescriptor: body.learningStandardEquivalenceStrengthDescriptor }),
      ...(body.learningStandardEquivalenceStrengthDescription && { learningStandardEquivalenceStrengthDescription: body.learningStandardEquivalenceStrengthDescription }),
      ...(body.effectiveDate && { effectiveDate: body.effectiveDate }),
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    });
    const rows = [side(source, target), side(target, source)];
    const table = this.dynamoDBClient.getTableName();
    await this.commit(client, context, rows.map((Item): TransactItem => ({ Put: { TableName: table, Item, ConditionExpression: 'attribute_not_exists(entityKey)' } })), {
      schoolId,
      action: 'LEARNING_STANDARD_EQUIVALENCE_CREATED',
      target: { type: 'LearningStandardEquivalenceAssociation', id: `${source.learningStandardId}:${target.learningStandardId}` },
      after: { source: source.learningStandardItemCode, target: target.learningStandardItemCode, strength: body.learningStandardEquivalenceStrengthDescriptor ?? null },
    }, 'LEARNING_STANDARD_EQUIVALENCE_EXISTS', 'These standards are already linked');
    this.logger.log(`learning standard equivalence created: schoolId=${schoolId} source=${source.learningStandardId} target=${target.learningStandardId}`);
    return dto(rows[0]);
  }

  async remove(schoolId: string, id: string, targetId: string, context: RequestContext): Promise<void> {
    await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const table = this.dynamoDBClient.getTableName();
    const keys = [EntityKeyBuilder.learningStandardEquivalence(schoolId, id, targetId), EntityKeyBuilder.learningStandardEquivalence(schoolId, targetId, id)];
    await this.commit(client, context, keys.map((entityKey): TransactItem => ({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey }, ConditionExpression: 'attribute_exists(entityKey)' } })), {
      schoolId,
      action: 'LEARNING_STANDARD_EQUIVALENCE_DELETED',
      target: { type: 'LearningStandardEquivalenceAssociation', id: `${id}:${targetId}` },
      before: { source: id, target: targetId },
    }, 'LEARNING_STANDARD_EQUIVALENCE_NOT_FOUND', 'These standards are not linked', NotFoundException);
  }

  private async pair(client: DynamoDBDocumentClient, schoolId: string, id: string, targetId: string, context: RequestContext): Promise<[LearningStandardEntity, LearningStandardEntity]> {
    if (id === targetId) throw new BadRequestException({ code: 'EQUIVALENCE_SAME_STANDARD', message: 'A standard is not linked to itself', meta: { learningStandardId: id } });
    return [await this.learningStandards.load(client, schoolId, id, context), await this.learningStandards.load(client, schoolId, targetId, context)];
  }

  private async commit(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    items: TransactItem[],
    event: Parameters<AcademicAuditService['commit']>[3][number],
    code: string,
    message: string,
    Refusal: typeof ConflictException | typeof NotFoundException = ConflictException,
  ): Promise<void> {
    try {
      await this.audit.commit(client, context, items, [event]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') throw new Refusal({ code, message, meta: { target: event.target.id } });
      throw error;
    }
  }
}
