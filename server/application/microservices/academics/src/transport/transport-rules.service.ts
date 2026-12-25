import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { TransportRulesView, UpdateTransportRulesDto } from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { RequestContext } from '../common/entities/base.entity';
import { failedAt } from './transport-rules';
import { allRules, transportRulesKey, type TransportRulesRow } from './transport-school-rules';

@Injectable()
export class TransportRulesService {
  constructor(private readonly dynamoDb: DynamoDBClientService, private readonly audit: AcademicAuditService) {}

  async read(schoolId: string, context: RequestContext): Promise<TransportRulesView> {
    const { row } = await this.open(schoolId, context);
    return view(schoolId, row);
  }

  async update(body: UpdateTransportRulesDto, context: RequestContext): Promise<TransportRulesView> {
    // The approved design: principals read the rules, an organization admin changes them.
    if (context.role !== 'TenantAdmin') {
      throw new ForbiddenException({ code: 'TRANSPORT_RULES_ADMIN_ONLY', message: 'An organization admin changes the transport rules' });
    }
    const { schoolId, rules } = body;
    const { client, row } = await this.open(schoolId, context);
    const next: TransportRulesRow = {
      tenantId: context.tenantId, entityKey: transportRulesKey(schoolId), entityType: 'TRANSPORT_RULES', schoolId,
      rules: { ...row?.rules, ...rules }, updatedAt: new Date().toISOString(), updatedBy: context.userId,
    };
    try {
      await this.audit.commit(client, context, [{ Put: {
        TableName: this.dynamoDb.getTableName(), Item: next,
        ...(row
          ? { ConditionExpression: 'updatedAt = :was', ExpressionAttributeValues: { ':was': row.updatedAt } }
          : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
      } }], [{ schoolId, action: 'TRANSPORT_RULES_CHANGED', target: { type: 'transport_settings', id: schoolId }, before: { ...row?.rules }, after: { ...rules } }]);
    } catch (error) {
      if (!failedAt(error, 0)) throw error;
      throw new ConflictException({ code: 'TRANSPORT_RULES_CHANGED', message: 'The rules changed while you were saving. Read them again' });
    }
    return view(schoolId, next);
  }

  private async open(schoolId: string, context: RequestContext) {
    const [transport, rules] = await Promise.all([academicFlagOn('acadTransport', context.tenantId), academicFlagOn('acadTransportRules', context.tenantId)]);
    if (!transport || !rules) {
      throw new NotFoundException({ code: 'TRANSPORT_RULES_DISABLED', message: 'Transport rules are not turned on for this school', meta: { flag: 'acadTransportRules' } });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDb.getItem<TransportRulesRow>(client, context.tenantId, transportRulesKey(schoolId), true);
    return { client, row };
  }
}

const view = (schoolId: string, row: TransportRulesRow | null): TransportRulesView =>
  ({ schoolId, rules: allRules(row?.rules), ...(row && { updatedAt: row.updatedAt }) });
