import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { buildAuditPut, pickAuditFields } from '../common/entities/finance-ledger-audit.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DiscountRuleEntity, createDiscountRuleEntity } from '../common/entities/discount-rule.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { discountRuleEntityToDto } from '../common/mappers/discount-rule.mapper';
import { AuditLoggerService, AuditAction } from '@app/logger';
import type { DiscountRule, CreateDiscountRuleDto, UpdateDiscountRuleDto } from '@aibrains/shared-types';
import { actDirectly, moneyRulesOn } from '../common/utils/money-approval';
import { discountChangeRaises } from './discount-change';

/**
 * Invoice generation applies `sibling` rules (by family size) and named-student
 * `scholarship` and `staff_child` rules (#1878). Early-payment and manual rules
 * were stored and silently never applied, so they are refused rather than left
 * to look in force.
 */
const APPLIED_CONDITIONS = new Set(['sibling', 'scholarship', 'staff_child']);

function assertConditionSupported(condition: { type: string; studentIds?: string[] } | undefined): void {
  if (!condition) return;
  if (!APPLIED_CONDITIONS.has(condition.type)) {
    throw new BadRequestException({
      code: FinanceErrors.DISCOUNT_RULE_TYPE_NOT_SUPPORTED,
      message: `A "${condition.type}" discount rule is not applied by invoice generation yet; only sibling, scholarship and staff-child rules are. Use a manual discount on the invoice instead.`,
      params: { conditionType: condition.type },
    });
  }
  if (condition.type !== 'sibling' && !(condition.studentIds?.length)) {
    throw new BadRequestException({
      code: FinanceErrors.DISCOUNT_RULE_TYPE_NOT_SUPPORTED,
      message: `A "${condition.type}" discount rule must name the students it applies to.`,
      params: { conditionType: condition.type },
    });
  }
}

@Injectable()
export class DiscountRulesService {
  private readonly logger = new Logger(DiscountRulesService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: FinanceEventsService,
    private readonly identityClient: IdentityClientService,
  ) {}

  /**
   * Named-student rules (scholarship, staff child) may only name students of
   * this school. Whether a child really is a staff member's is the school's
   * decision, which the rule's author makes; the server cannot know it.
   */
  private async assertStudentsInSchool(
    schoolId: string,
    condition: { type: string; studentIds?: string[] } | undefined,
    context: RequestContext,
  ): Promise<void> {
    if (!condition?.studentIds?.length) return;
    const directory = await this.identityClient.getStudentDirectoryBySchool(schoolId, context);
    const unknown = condition.studentIds.filter((id) => !directory.has(id));
    if (unknown.length > 0) {
      throw new BadRequestException({
        code: FinanceErrors.DISCOUNT_RULE_STUDENT_NOT_IN_SCHOOL,
        message: `${unknown.length} of the named students are not students of this school.`,
        params: { count: unknown.length, studentIds: unknown.slice(0, 5) },
      });
    }
  }

  async create(
    schoolId: string,
    dto: CreateDiscountRuleDto,
    context: RequestContext,
    options: { discountRuleId?: string } = {},
  ): Promise<DiscountRule> {
    if (await moneyRulesOn(context)) await actDirectly(this.identityClient, schoolId, context, 'discount_rule');
    assertConditionSupported(dto.condition);
    await this.assertStudentsInSchool(schoolId, dto.condition, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const entity = createDiscountRuleEntity(context.tenantId, schoolId, dto, context.userId, options.discountRuleId);

    await this.dynamoDBClient.putItemWithAudit(
      client,
      entity,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'discount_rule.created',
        subjectType: 'DISCOUNT_RULE',
        subjectId: entity.discountRuleId,
        schoolId,
        after: { type: entity.type, value: entity.value, isActive: entity.isActive },
      }, context),
      'attribute_not_exists(entityKey)',
    );

    this.logger.log(
      `DiscountRuleCreated: tenantId=${context.tenantId}, schoolId=${schoolId}, id=${entity.discountRuleId}`,
    );

    this.auditLogger.log(
      AuditAction.DISCOUNT_RULE_CREATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'DISCOUNT_RULE', id: entity.discountRuleId, name: entity.name },
      { schoolId, discountType: entity.type, value: entity.value },
    );

    return discountRuleEntityToDto(entity);
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: {
      academicYearId?: string;
      isActive?: boolean;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{ items: DiscountRule[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    // Build filter expression
    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};

    if (options.academicYearId) {
      filterParts.push('academicYearId = :academicYearId');
      filterValues[':academicYearId'] = options.academicYearId;
    }
    if (options.isActive !== undefined) {
      filterParts.push('isActive = :isActive');
      filterValues[':isActive'] = options.isActive;
    }

    const result = await this.dynamoDBClient.queryGSI<DiscountRuleEntity>(
      client,
      'GSI1',
      gsi1pk,
      'DISCOUNT_RULE',
      'begins_with',
      filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      Object.keys(filterValues).length > 0 ? filterValues : undefined,
      undefined,
      options.limit || 50,
      true,
      decodeCursor(options.cursor),
    );

    return {
      items: result.items.map(discountRuleEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  async get(
    schoolId: string,
    discountRuleId: string,
    context: RequestContext,
  ): Promise<DiscountRule> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.discountRule(schoolId, discountRuleId);

    const entity = await this.dynamoDBClient.getItem<DiscountRuleEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!entity) {
      throw new NotFoundException(`Discount rule ${discountRuleId} not found`);
    }

    return discountRuleEntityToDto(entity);
  }

  async update(
    schoolId: string,
    discountRuleId: string,
    dto: UpdateDiscountRuleDto,
    context: RequestContext,
  ): Promise<DiscountRule> {
    if (dto.condition) assertConditionSupported(dto.condition);
    await this.assertStudentsInSchool(schoolId, dto.condition, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.discountRule(schoolId, discountRuleId);

    // Verify exists
    const existing = await this.dynamoDBClient.getItem<DiscountRuleEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) {
      throw new NotFoundException(`Discount rule ${discountRuleId} not found`);
    }
    if (discountChangeRaises(existing, dto) && (await moneyRulesOn(context))) {
      await actDirectly(this.identityClient, schoolId, context, 'discount_rule');
    }

    const updateFields = Object.entries(dto).filter(([, v]) => v !== undefined);

    const setParts: string[] = ['updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#v = #v + :one'];
    const exprValues: Record<string, any> = {
      ':updatedAt': new Date().toISOString(),
      ':updatedBy': context.userId,
      ':one': 1,
      ':currentVersion': existing.version,
    };
    const exprNames: Record<string, string> = { '#v': 'version' };

    // Aliased: `name` and `value` are DynamoDB reserved words.
    for (const [key, value] of updateFields) {
      setParts.push(`#f_${key} = :f_${key}`);
      exprNames[`#f_${key}`] = key;
      exprValues[`:f_${key}`] = value;
    }

    // If name or priority changed, update GSI1SK
    if (dto.name !== undefined || dto.priority !== undefined) {
      const newName = dto.name ?? existing.name;
      const newPriority = dto.priority ?? existing.priority;
      setParts.push('gsi1sk = :gsi1sk');
      exprValues[':gsi1sk'] = `DISCOUNT_RULE#${String(newPriority).padStart(3, '0')}#${newName.toUpperCase()}`;
    }

    const updated = await this.dynamoDBClient.updateItemWithAudit<DiscountRuleEntity>(
      client,
      context.tenantId,
      entityKey,
      `SET ${setParts.join(', ')}`,
      exprValues,
      '#v = :currentVersion',
      exprNames,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'discount_rule.updated',
        subjectType: 'DISCOUNT_RULE',
        subjectId: discountRuleId,
        schoolId,
        before: pickAuditFields(existing, updateFields.map(([k]) => k)),
        after: Object.fromEntries(updateFields),
      }, context),
    );

    this.logger.log(
      `DiscountRuleUpdated: tenantId=${context.tenantId}, schoolId=${schoolId}, id=${discountRuleId}`,
    );

    this.auditLogger.log(
      AuditAction.DISCOUNT_RULE_UPDATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'DISCOUNT_RULE', id: discountRuleId, name: updated.name },
      { schoolId, updatedFields: updateFields.map(([k]) => k) },
    );

    return discountRuleEntityToDto(updated);
  }

  async delete(
    schoolId: string,
    discountRuleId: string,
    context: RequestContext,
  ): Promise<DiscountRule> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.discountRule(schoolId, discountRuleId);

    // Verify exists
    const existing = await this.dynamoDBClient.getItem<DiscountRuleEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) {
      throw new NotFoundException(`Discount rule ${discountRuleId} not found`);
    }

    // Soft delete: set isActive=false and update GSI1SK to move out of active queries
    const updated = await this.dynamoDBClient.updateItemWithAudit<DiscountRuleEntity>(
      client,
      context.tenantId,
      entityKey,
      'SET isActive = :isActive, updatedAt = :updatedAt, updatedBy = :updatedBy, gsi1sk = :gsi1sk, #v = #v + :one',
      {
        ':isActive': false,
        ':updatedAt': new Date().toISOString(),
        ':updatedBy': context.userId,
        ':gsi1sk': `DISCOUNT_RULE#DELETED#${existing.name.toUpperCase()}`,
        ':one': 1,
        ':currentVersion': existing.version,
      },
      '#v = :currentVersion',
      { '#v': 'version' },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'discount_rule.deleted',
        subjectType: 'DISCOUNT_RULE',
        subjectId: discountRuleId,
        schoolId,
        before: { isActive: existing.isActive },
        after: { isActive: false },
      }, context),
    );

    this.logger.log(
      `DiscountRuleDeleted (soft): tenantId=${context.tenantId}, schoolId=${schoolId}, id=${discountRuleId}`,
    );

    this.auditLogger.log(
      AuditAction.DISCOUNT_RULE_DELETED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'DISCOUNT_RULE', id: discountRuleId, name: existing.name },
      { schoolId },
    );

    return discountRuleEntityToDto(updated);
  }

  async getApplicableDiscounts(
    schoolId: string,
    feeType: string,
    context: RequestContext,
  ): Promise<DiscountRule[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const result = await this.dynamoDBClient.queryGSI<DiscountRuleEntity>(
      client,
      'GSI1',
      gsi1pk,
      'DISCOUNT_RULE',
      'begins_with',
      'isActive = :isActive',
      { ':isActive': true },
      undefined,
      100,
      false,
    );

    // Client-side filter: match rules whose applicableFeeTypes includes the requested feeType
    const matching = result.items.filter(
      (rule) => rule.applicableFeeTypes.includes(feeType as any),
    );

    // Already sorted by priority via GSI1SK (priority is zero-padded in the sort key)
    return matching.map(discountRuleEntityToDto);
  }
}
