import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { assertStudentConfirmedInSchool } from '../common/utils/student-school';
import { CreditNoteEntity, createCreditNoteEntity } from '../common/entities/credit-note.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { creditNoteEntityToDto } from '../common/mappers/credit-note.mapper';
import { FinanceErrors } from '../common/errors/finance-errors';
import { AuditLoggerService, AuditAction } from '@app/logger';
import type { CreditNote, CreateCreditNoteDto, ApplyCreditNoteDto } from '@aibrains/shared-types';

@Injectable()
export class CreditNotesService {
  private readonly logger = new Logger(CreditNotesService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: FinanceEventsService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async create(
    schoolId: string,
    dto: CreateCreditNoteDto,
    context: RequestContext,
  ): Promise<CreditNote> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Verify the student's billing account exists
    const billingAccountKey = EntityKeyBuilder.billingAccount(schoolId, dto.studentId);
    const billingAccount = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client,
      context.tenantId,
      billingAccountKey,
    );
    if (!billingAccount) {
      throw new NotFoundException(`Billing account for student ${dto.studentId} not found in school ${schoolId}`);
    }
    // F-19: an account can exist at a school the student does not attend.
    const student = await this.identityClient.getStudentInfo(dto.studentId, { ...context, schoolId }, { strict: true });
    assertStudentConfirmedInSchool(student, dto.studentId, schoolId);

    const entity = createCreditNoteEntity(
      context.tenantId,
      schoolId,
      {
        studentAccountId: billingAccount.accountId,
        studentId: dto.studentId,
        amount: dto.amount,
        currency: dto.currency,
        type: dto.type,
        description: dto.description,
        fundingSource: dto.fundingSource,
        effectiveDate: dto.effectiveDate,
        expiryDate: dto.expiryDate,
      },
      context.userId,
    );

    await this.dynamoDBClient.putItemWithAudit(
      client,
      entity,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'credit_note.created',
        subjectType: 'CREDIT_NOTE',
        subjectId: entity.creditNoteId,
        schoolId,
        studentId: dto.studentId,
        reason: dto.description,
        amount: entity.amount,
        after: { status: entity.status, type: entity.type },
      }, context),
    );

    this.auditLogger.log(
      AuditAction.CREDIT_NOTE_CREATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'CREDIT_NOTE', id: entity.creditNoteId, name: entity.description },
      { schoolId, studentId: dto.studentId, amount: entity.amount, type: entity.type },
    );

    return creditNoteEntityToDto(entity);
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: {
      status?: string;
      type?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{ items: CreditNote[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    // Build filter expression
    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};

    if (options.status) {
      filterParts.push('#st = :status');
      filterValues[':status'] = options.status;
    }
    if (options.type) {
      filterParts.push('#tp = :type');
      filterValues[':type'] = options.type;
    }

    const result = await this.dynamoDBClient.queryGSI<CreditNoteEntity>(
      client,
      'GSI1',
      gsi1pk,
      'CREDIT_NOTE',
      'begins_with',
      filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      Object.keys(filterValues).length > 0 ? filterValues : undefined,
      // Expression attribute names to avoid reserved-word collisions
      filterParts.length > 0
        ? {
            ...(options.status ? { '#st': 'status' } : {}),
            ...(options.type ? { '#tp': 'type' } : {}),
          }
        : undefined,
      options.limit || 50,
      true,
      decodeCursor(options.cursor),
    );

    return {
      items: result.items.map(creditNoteEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  async get(
    schoolId: string,
    creditNoteId: string,
    context: RequestContext,
  ): Promise<CreditNote> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.creditNote(schoolId, creditNoteId);

    const entity = await this.dynamoDBClient.getItem<CreditNoteEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!entity) {
      throw new NotFoundException(`Credit note ${creditNoteId} not found`);
    }

    return creditNoteEntityToDto(entity);
  }

  async getByStudent(
    studentId: string,
    context: RequestContext,
  ): Promise<{ items: CreditNote[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi2pk = GSIKeyBuilder.studentScope(context.tenantId, studentId);

    const result = await this.dynamoDBClient.queryGSI<CreditNoteEntity>(
      client,
      'GSI2',
      gsi2pk,
      'CREDIT_NOTE',
      'begins_with',
    );

    return {
      items: result.items.map(creditNoteEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Disabled — owner decision 2026-11-10
   * (docs/finance/billing-collection-sprint-plan.md, S0.2).
   *
   * The previous implementation lowered `invoice.amountDue` and wrote nothing
   * else: no ledger entry, no account update, and no version or non-negativity
   * condition on the invoice. Worse, every payment recomputes
   * `amountDue = grandTotal − amountPaid`, so the next payment on a credited
   * invoice erased the credit and re-billed the family what was waived.
   *
   * Apply has no UI and no internal caller, so it is refused outright rather
   * than half-fixed. The replacement — an `amountCredited` the payment and
   * refund paths respect — is specified in the same plan's parking lot.
   * Create, list, get and cancel are unaffected.
   *
   * The route stays registered on purpose: removing it would turn this
   * refusal into API Gateway's opaque `403 Missing Authentication Token`.
   */
  async apply(
    schoolId: string,
    creditNoteId: string,
    dto: ApplyCreditNoteDto,
    context: RequestContext,
  ): Promise<CreditNote> {
    // An attempt is worth seeing in the logs: it means someone is relying on a
    // capability that is switched off.
    this.logger.warn(
      `apply refused (disabled): creditNote=${creditNoteId} invoice=${dto.invoiceId} ` +
        `school=${schoolId} user=${context.userId}`,
    );
    throw new BadRequestException({
      code: FinanceErrors.CREDIT_NOTE_APPLY_DISABLED,
      message:
        'Applying a credit note to an invoice is temporarily disabled: the ' +
        'credit would be lost the next time a payment is recorded on that ' +
        'invoice. Credit notes can still be created, viewed and cancelled.',
    });
  }

  async cancel(
    schoolId: string,
    creditNoteId: string,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.creditNote(schoolId, creditNoteId);

    const entity = await this.dynamoDBClient.getItem<CreditNoteEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!entity) {
      throw new NotFoundException(`Credit note ${creditNoteId} not found`);
    }

    if (entity.status !== 'active') {
      throw new BadRequestException(`Cannot cancel credit note with status: ${entity.status}`);
    }

    const now = new Date().toISOString();

    await this.dynamoDBClient.updateItemWithAudit<CreditNoteEntity>(
      client,
      context.tenantId,
      entityKey,
      'SET #st = :status, gsi1sk = :gsi1sk, updatedAt = :now, updatedBy = :userId, #v = #v + :one',
      {
        ':status': 'cancelled',
        ':gsi1sk': `CREDIT_NOTE#cancelled#${entity.effectiveDate}`,
        ':now': now,
        ':userId': context.userId,
        ':one': 1,
        ':currentVersion': entity.version,
      },
      '#v = :currentVersion',
      { '#v': 'version', '#st': 'status' },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'credit_note.cancelled',
        subjectType: 'CREDIT_NOTE',
        subjectId: creditNoteId,
        schoolId,
        studentId: entity.studentId,
        amount: entity.amount,
        before: { status: entity.status },
        after: { status: 'cancelled' },
      }, context),
    );

    this.auditLogger.log(
      AuditAction.CREDIT_NOTE_CANCELLED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'CREDIT_NOTE', id: creditNoteId },
      { schoolId, previousStatus: entity.status, newStatus: 'cancelled' },
    );
  }
}
