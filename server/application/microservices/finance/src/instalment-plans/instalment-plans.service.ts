import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { INSTALMENT_PLAN_PREFIX, InstalmentPlanEntity, createInstalmentPlanEntity } from '../common/entities/instalment-plan.entity';
import { validatePlan, type InstalmentInput } from './instalment-plan';
import { addMoney } from '../common/utils/money';
import { plansOf } from './plan-view';
import type { AgreeInstalmentPlanDto, CreateInstalmentPlanDto, InstalmentPlanView } from '@aibrains/shared-types';
import { actDirectly, moneyRulesOn, moneyStanding } from '../common/utils/money-approval';
import { FinanceErrors } from '../common/errors/finance-errors';
import { FinanceAuditService } from '../common/services/finance-audit.service';

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

/** The school's plan rows, up to the ceiling; undefined when there are more. */
export async function readSchoolPlanRows(
  dynamo: DynamoDBClientService,
  client: Client,
  tenantId: string,
  schoolId: string,
  ceiling = 4000,
): Promise<InstalmentPlanEntity[] | undefined> {
  const out: InstalmentPlanEntity[] = [];
  let cursor: string | undefined;
  do {
    const page = await dynamo.queryGSI<InstalmentPlanEntity>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), INSTALMENT_PLAN_PREFIX, 'begins_with',
      undefined, undefined, undefined, 500, true, decodeCursor(cursor),
    );
    out.push(...page.items);
    if (out.length > ceiling) return undefined;
    cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
  } while (cursor);
  return out;
}

@Injectable()
export class InstalmentPlansService {
  private readonly logger = new Logger(InstalmentPlansService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly audit: FinanceAuditService,
  ) {}

  /** The school's today. Falls back to the server's clock when the time zone cannot be read, and says so. */
  private async today(context: RequestContext): Promise<string> {
    const tz = await this.identityClient.getTenantTimezone(context).catch((err: unknown) => {
      this.logger.warn(`school time zone unreadable, using the default for today's date: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    return localIsoDate(tz);
  }

  async create(schoolId: string, dto: CreateInstalmentPlanDto, context: RequestContext, options: { planId?: string } = {}): Promise<InstalmentPlanView> {
    const needsAgreement = await moneyRulesOn(context);
    if (needsAgreement) await actDirectly(this.identityClient, schoolId, context, 'instalment_plan');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const account = await this.account(client, context.tenantId, schoolId, dto.studentId);
    const today = await this.today(context);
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
        ...(needsAgreement ? { needsAgreement: true } : {}),
      },
      context.userId,
      options.planId,
    );
    await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    await this.audit.emit(
      'finance.instalment_plan.created',
      { schoolId, studentId: dto.studentId, metadata: { planId: entity.rowId, instalments: instalments.length, total: addMoney(...instalments.map((i) => i.amount)), ...(context.noSecondPerson ? { noSecondPerson: true } : {}) } },
      context,
    );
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
      await this.audit.emit('finance.instalment_plan.cancelled', { schoolId, studentId: plan.studentId, metadata: { planId } }, context);
      rows.push(entity);
    }
    const account = await this.account(client, context.tenantId, schoolId, plan.studentId);
    const today = await this.today(context);
    return plansOf(rows, account.totalPaid ?? 0, today).find((p) => p.id === planId)!;
  }

  /**
   * #2357 — the family agrees to a plan the principal approved, and it starts.
   * A parent of the student agrees in the app; the principal, the accountant or
   * a tenant administrator records an agreement given at the office.
   */
  async agree(schoolId: string, planId: string, dto: AgreeInstalmentPlanDto, context: RequestContext): Promise<InstalmentPlanView> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const plan = await this.dynamoDBClient.getItem<InstalmentPlanEntity>(client, context.tenantId, `${INSTALMENT_PLAN_PREFIX}${schoolId}#${planId}`);
    if (!plan || plan.kind !== 'plan' || plan.schoolId !== schoolId) throw new NotFoundException(`No instalment plan ${planId}`);
    const agreedVia = await this.agreedVia(schoolId, plan.studentId, context);
    const rows = await this.studentRows(client, context.tenantId, schoolId, plan.studentId);
    const account = await this.account(client, context.tenantId, schoolId, plan.studentId);
    const today = await this.today(context);
    const view = plansOf(rows, account.totalPaid ?? 0, today).find((p) => p.id === planId);
    if (view?.state !== 'awaiting_family') {
      throw new ConflictException({
        code: FinanceErrors.INSTALMENT_PLAN_NOT_AWAITING_FAMILY,
        message: 'This plan is not waiting for the family to agree.',
        params: { state: view?.state ?? null },
      });
    }
    const entity = createInstalmentPlanEntity(
      context.tenantId,
      schoolId,
      { kind: 'plan_agreed', studentId: plan.studentId, planId, agreedVia, note: dto.note },
      context.userId,
    );
    await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    await this.audit.emit('finance.instalment_plan.agreed', { schoolId, studentId: plan.studentId, metadata: { planId, agreedVia } }, context);
    rows.push(entity);
    return plansOf(rows, account.totalPaid ?? 0, today).find((p) => p.id === planId)!;
  }

  private async agreedVia(schoolId: string, studentId: string, context: RequestContext): Promise<'family' | 'recorded'> {
    const standing = await moneyStanding(this.identityClient, schoolId, context);
    if (standing === 'principal' || standing === 'asker') return 'recorded';
    const roles = await this.identityClient.getSchoolRoles(context.userId, schoolId, context);
    if (roles.includes('Parent')) {
      const linked = await this.identityClient.getLinkedStudentIds(context.userId, schoolId, context);
      if (linked.includes(studentId)) return 'family';
    }
    throw new ForbiddenException({
      code: FinanceErrors.MONEY_ACTION_NOT_ALLOWED,
      message: "Only the student's parent, or the principal or accountant recording it, can agree to this plan.",
      params: { kind: 'instalment_plan' },
    });
  }

  /** #2357 — a plan the principal approved, waiting for the student's family to agree. Read by that family or finance staff. */
  async waitingForFamily(schoolId: string, studentId: string, context: RequestContext): Promise<{ items: InstalmentPlanView[] }> {
    await this.agreedVia(schoolId, studentId, context);
    const { items } = await this.list(schoolId, studentId, context);
    return { items: items.filter((p) => p.state === 'awaiting_family') };
  }

  /** A student's plans, newest first, each with its state today. */
  async list(schoolId: string, studentId: string, context: RequestContext): Promise<{ items: InstalmentPlanView[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [rows, account, today] = await Promise.all([
      this.studentRows(client, context.tenantId, schoolId, studentId),
      this.dynamoDBClient.getItem<BillingAccountEntity>(client, context.tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId)),
      this.today(context),
    ]);
    return { items: plansOf(rows, account?.totalPaid ?? 0, today) };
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
