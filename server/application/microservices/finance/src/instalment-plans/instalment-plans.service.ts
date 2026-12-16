import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { INSTALMENT_PLAN_PREFIX, InstalmentPlanEntity, createInstalmentPlanEntity } from '../common/entities/instalment-plan.entity';
import { validatePlan, type InstalmentInput } from './instalment-plan';
import { plansOf } from './plan-view';
import type { CreateInstalmentPlanDto, InstalmentPlanView } from './instalment-plan.schema';

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

@Injectable()
export class InstalmentPlansService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async create(schoolId: string, dto: CreateInstalmentPlanDto, context: RequestContext): Promise<InstalmentPlanView> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const account = await this.account(client, context.tenantId, schoolId, dto.studentId);
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null));
    const instalments = dto.instalments as InstalmentInput[];
    const problem = validatePlan(instalments, account.balance, today);
    if (problem) {
      throw new BadRequestException({ code: `INSTALMENT_PLAN_${problem}`, message: `This plan cannot be made: ${problem}.` });
    }
    const entity = createInstalmentPlanEntity(
      context.tenantId,
      schoolId,
      {
        kind: 'plan',
        studentId: dto.studentId,
        instalments: instalments.map((i) => ({ dueDate: i.dueDate, amount: i.amount })),
        totalPaidAtPlan: account.totalPaid ?? 0,
        balanceAtPlan: account.balance,
        note: dto.note,
      },
      context.userId,
    );
    await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    return plansOf([entity], account.totalPaid ?? 0, today)[0];
  }

  /** Ends a plan. Cancelling a plan that is already cancelled returns it as it is. */
  async cancel(schoolId: string, planId: string, context: RequestContext): Promise<InstalmentPlanView> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const plan = await this.dynamoDBClient.getItem<InstalmentPlanEntity>(client, context.tenantId, `${INSTALMENT_PLAN_PREFIX}${schoolId}#${planId}`);
    if (!plan || plan.kind !== 'plan' || plan.schoolId !== schoolId) throw new NotFoundException(`No instalment plan ${planId}`);
    const rows = await this.studentRows(client, context.tenantId, schoolId, plan.studentId);
    if (!rows.some((r) => r.kind === 'plan_cancelled' && r.planId === planId)) {
      const entity = createInstalmentPlanEntity(context.tenantId, schoolId, { kind: 'plan_cancelled', studentId: plan.studentId, planId }, context.userId);
      await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
      rows.push(entity);
    }
    const account = await this.account(client, context.tenantId, schoolId, plan.studentId);
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null));
    return plansOf(rows, account.totalPaid ?? 0, today).find((p) => p.id === planId)!;
  }

  /** A student's plans, newest first, each with its state today. */
  async list(schoolId: string, studentId: string, context: RequestContext): Promise<{ items: InstalmentPlanView[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [rows, account, tz] = await Promise.all([
      this.studentRows(client, context.tenantId, schoolId, studentId),
      this.dynamoDBClient.getItem<BillingAccountEntity>(client, context.tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId)),
      this.identityClient.getTenantTimezone(context).catch(() => null),
    ]);
    return { items: plansOf(rows, account?.totalPaid ?? 0, localIsoDate(tz)) };
  }

  private async account(client: Client, tenantId: string, schoolId: string, studentId: string): Promise<BillingAccountEntity> {
    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(client, tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId));
    if (!account) throw new NotFoundException(`No billing account for student ${studentId}`);
    return account;
  }

  private async studentRows(client: Client, tenantId: string, schoolId: string, studentId: string): Promise<InstalmentPlanEntity[]> {
    const out: InstalmentPlanEntity[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<InstalmentPlanEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `${INSTALMENT_PLAN_PREFIX}${studentId}#`, 'begins_with',
        undefined, undefined, undefined, 200, true, decodeCursor(cursor),
      );
      out.push(...page.items);
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor && out.length < 1000);
    return out;
  }
}
