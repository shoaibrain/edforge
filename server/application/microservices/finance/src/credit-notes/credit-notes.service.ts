import { localIsoDate } from '@app/common-utils';
import { financeSwitchOn } from '../common/flags/finance-flags';
import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, Optional } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { assertStudentConfirmedInSchool } from '../common/utils/student-school';
import { CreditNoteEntity, createCreditNoteEntity } from '../common/entities/credit-note.entity';
import { resolveTenantCurrency } from '../common/utils/tenant-currency';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { creditNoteEntityToDto } from '../common/mappers/credit-note.mapper';
import { ledgerAuditEntityToDto } from '../common/mappers/ledger-audit.mapper';
import { ledgerAuditKeyPrefix } from '../common/entities/finance-ledger-audit.builder';
import type { LedgerAuditEntity } from '../common/entities/finance-ledger-audit.entity';
import { moneyRequestKey, type MoneyRequestEntity } from '../common/entities/money-request.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { assertConcessionApprover } from '../common/utils/concession-approver';
import { actDirectly, moneyRulesOn } from '../common/utils/money-approval';
import { cmpMoney, subMoney } from '../common/utils/money';
import { requestHash } from '../common/utils/request-hash';
import { financeFlagOn } from '../common/flags/finance-flags';
import {
  createAdjustmentIdempotencySentinel,
  type AdjustmentIdempotencySentinel,
} from '../common/entities/invoice.entity';
import { PaperCheckService } from '../common/services/paper-check.service';
import { InvoicesService } from '../invoices/invoices.service';
import { AuditLoggerService, AuditAction } from '@app/logger';
import { creditNoteCreateTypeEnum } from '@aibrains/shared-types';
import type { CreditNote, CreditNoteHistory, CreateCreditNoteDto, ApplyCreditNoteDto, InvoiceAdjustment } from '@aibrains/shared-types';

/**
 * A create without an idempotency key that repeats, field for field, what the
 * same person made this recently is that send again: a double press, or a
 * press after an answer that never arrived.
 */
const SAME_SEND_MS = 2 * 60 * 1000;

interface CreditNoteSend {
  creditNoteId: string;
  sentAtMs: number;
}

const APPLICABLE_TYPES: ReadonlySet<string> = new Set(creditNoteCreateTypeEnum.options);
const NEW_REASONS: ReadonlySet<string> = new Set(['sibling_discount', 'charged_in_error']);

/** Refuses the newer credit note reasons while finCreditNoteReasons is off, at ask time and at create time alike. */
export async function assertCreditNoteReasonAllowed(type: string, tenantId: string): Promise<void> {
  if (NEW_REASONS.has(type) && !(await financeFlagOn('finCreditNoteReasons', tenantId))) {
    throw new NotFoundException({ code: FinanceErrors.FEATURE_DISABLED, message: 'Cannot find resource', params: { flag: 'finCreditNoteReasons' } });
  }
}

@Injectable()
export class CreditNotesService {
  private readonly logger = new Logger(CreditNotesService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: FinanceEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly invoicesService: InvoicesService,
    @Optional() private readonly paperCheck?: PaperCheckService,
  ) {}

  async create(
    schoolId: string,
    dto: CreateCreditNoteDto,
    context: RequestContext,
    options: { creditNoteId?: string } = {},
  ): Promise<CreditNote> {
    await assertCreditNoteReasonAllowed(dto.type, context.tenantId);
    if (await moneyRulesOn(context)) {
      await actDirectly(this.identityClient, schoolId, context, 'credit_note');
    } else {
      await assertConcessionApprover(this.identityClient, schoolId, context, 'credit_note_create');
    }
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

    const bodyHash = dto.idempotencyKey ? requestHash({ ...dto, idempotencyKey: undefined }) : undefined;
    const creditNoteId = options.creditNoteId
      ?? (dto.idempotencyKey ? this.noteIdFor(context, schoolId, dto.idempotencyKey) : undefined);
    if (bodyHash) {
      const replayed = await this.replayCreate(client, context, schoolId, creditNoteId!, bodyHash);
      if (replayed) return replayed;
    }

    const currency = await resolveTenantCurrency(this.identityClient, dto.currency, context);
    const entity = createCreditNoteEntity(
      context.tenantId,
      schoolId,
      {
        studentAccountId: billingAccount.accountId,
        studentId: dto.studentId,
        amount: dto.amount,
        currency,
        type: dto.type,
        description: dto.description,
        fundingSource: dto.fundingSource,
        effectiveDate: dto.effectiveDate,
        expiryDate: dto.expiryDate,
      },
      context.userId,
      creditNoteId,
    );
    if (bodyHash) entity.bodyHash = bodyHash;

    const audit = buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
      action: 'credit_note.created',
      subjectType: 'CREDIT_NOTE',
      subjectId: entity.creditNoteId,
      schoolId,
      studentId: dto.studentId,
      reason: dto.description,
      amount: entity.amount,
      after: { status: entity.status, type: entity.type },
    }, context);

    if (creditNoteId) {
      try {
        await this.dynamoDBClient.putItemWithAudit(client, entity, audit, 'attribute_not_exists(entityKey)');
      } catch (err) {
        const replayed = bodyHash && (await this.replayCreate(client, context, schoolId, creditNoteId, bodyHash));
        if (replayed) return replayed;
        throw err;
      }
    } else {
      const first = await this.putUnlessJustSent(client, context, schoolId, requestHash([context.userId, dto]), entity, audit);
      if (first) return first;
    }

    this.auditLogger.log(
      AuditAction.CREDIT_NOTE_CREATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'CREDIT_NOTE', id: entity.creditNoteId, name: entity.description },
      { schoolId, studentId: dto.studentId, amount: entity.amount, type: entity.type },
    );

    return creditNoteEntityToDto(entity);
  }

  /**
   * Writes the note with the record of its send, in one transaction. Returns
   * the note an identical send made moments ago instead of writing, unless
   * that one has been cancelled since.
   */
  private async putUnlessJustSent(
    client: any,
    context: RequestContext,
    schoolId: string,
    sendHash: string,
    entity: CreditNoteEntity,
    audit: ReturnType<typeof buildAuditPut>,
  ): Promise<CreditNote | null> {
    const entityKey = EntityKeyBuilder.creditNoteSend(schoolId, sendHash);
    for (let attempt = 1; ; attempt++) {
      const sent = await this.dynamoDBClient.getItem<CreditNoteSend>(client, context.tenantId, entityKey, { consistentRead: true });
      if (sent && Date.now() - sent.sentAtMs < SAME_SEND_MS) {
        const note = await this.dynamoDBClient.getItem<CreditNoteEntity>(
          client,
          context.tenantId,
          EntityKeyBuilder.creditNote(schoolId, sent.creditNoteId),
          { consistentRead: true },
        );
        if (note && note.status !== 'cancelled') {
          this.logger.log({ action: 'credit_note.create_repeat_answered', schoolId, creditNoteId: sent.creditNoteId });
          return creditNoteEntityToDto(note);
        }
      }
      try {
        await this.dynamoDBClient.putItemWithAudit(client, entity, audit, 'attribute_not_exists(entityKey)', [
          {
            Put: {
              TableName: this.dynamoDBClient.getTableName(),
              Item: { tenantId: context.tenantId, entityKey, creditNoteId: entity.creditNoteId, sentAtMs: Date.now() },
              ...(sent
                ? { ConditionExpression: 'creditNoteId = :seen', ExpressionAttributeValues: { ':seen': sent.creditNoteId } }
                : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
            },
          },
        ]);
        return null;
      } catch (err) {
        // Lost the write to a concurrent send: read again and answer with its note.
        if (attempt === 3) throw err;
      }
    }
  }

  private noteIdFor(context: RequestContext, schoolId: string, key: string): string {
    const h = requestHash(['credit-note', context.tenantId, schoolId, context.userId, key]);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

  private async replayCreate(client: any, context: RequestContext, schoolId: string, creditNoteId: string, bodyHash: string): Promise<CreditNote | null> {
    const prior = await this.dynamoDBClient.getItem<CreditNoteEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.creditNote(schoolId, creditNoteId),
      { consistentRead: true },
    );
    if (!prior) return null;
    if (prior.bodyHash !== bodyHash) {
      throw new ConflictException({
        code: FinanceErrors.IDEMPOTENCY_KEY_REUSED,
        message: 'This idempotency key was already used for a different credit note.',
      });
    }
    return creditNoteEntityToDto(prior);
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
  ): Promise<{ items: CreditNote[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean }> {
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

    const result = await queryGSIMatches<CreditNoteEntity>(this.dynamoDBClient, client, 'GSI1', gsi1pk, {
      skPrefix: 'CREDIT_NOTE',
      ...(filterParts.length > 0
        ? {
            filterExpression: filterParts.join(' AND '),
            expressionAttributeValues: filterValues,
            // Expression attribute names to avoid reserved-word collisions
            expressionAttributeNames: {
              ...(options.status ? { '#st': 'status' } : {}),
              ...(options.type ? { '#tp': 'type' } : {}),
            },
          }
        : {}),
      limit: options.limit || 50,
      cursor: options.cursor,
    });

    return {
      items: result.items.map(creditNoteEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      ...(result.partial ? { partial: true } : {}),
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

  /**
   * Who issued the note, who approved it, when and why, with its audit rows.
   * A note made through a money request shares its id, so the request says who
   * asked; one made directly was issued and approved by the same person. What
   * an older note never recorded is said in `notRecorded`.
   */
  async history(schoolId: string, creditNoteId: string, context: RequestContext): Promise<CreditNoteHistory> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [note, request, rows] = await Promise.all([
      this.dynamoDBClient.getItem<CreditNoteEntity>(client, context.tenantId, EntityKeyBuilder.creditNote(schoolId, creditNoteId)),
      this.dynamoDBClient.getItem<MoneyRequestEntity>(client, context.tenantId, moneyRequestKey(schoolId, creditNoteId)),
      this.auditRows(client, schoolId, creditNoteId, context),
    ]);
    if (!note) {
      throw new NotFoundException({ code: FinanceErrors.CREDIT_NOTE_NOT_FOUND, message: `Credit note ${creditNoteId} not found` });
    }
    const asked = request?.kind === 'credit_note' ? request : undefined;
    const issuedBy = asked?.requestedBy ?? note.createdBy;
    const approvedBy = asked?.decidedBy ?? note.approvedBy;
    const reason = asked?.reason ?? note.description;
    const approval = !issuedBy || !approvedBy ? 'not_recorded' : issuedBy === approvedBy ? 'same_person' : 'another_person';
    return {
      creditNoteId,
      studentId: note.studentId,
      type: note.type,
      amount: note.amount,
      currency: note.currency as CreditNoteHistory['currency'],
      status: note.status,
      ...(issuedBy ? { issuedBy } : {}),
      issuedAt: asked?.requestedAt ?? note.createdAt,
      approval,
      ...(approvedBy ? { approvedBy, approvedAt: asked?.decidedAt ?? note.createdAt } : {}),
      ...(reason ? { reason } : {}),
      ...(asked?.approvalNotes ? { approvalNotes: asked.approvalNotes } : {}),
      notRecorded: [
        ...(issuedBy ? [] : ['Who issued this credit note was not recorded.']),
        ...(reason ? [] : ['No reason was recorded for this credit note.']),
        ...(approvedBy ? [] : ['No approver was recorded for this credit note.']),
      ],
      events: rows.map(ledgerAuditEntityToDto),
    };
  }

  /** The history of every credit note applied to one invoice. */
  async historyForInvoice(schoolId: string, invoiceId: string, context: RequestContext): Promise<{ items: CreditNoteHistory[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const invoice = await this.dynamoDBClient.getItem<InvoiceEntity>(client, context.tenantId, EntityKeyBuilder.invoice(schoolId, invoiceId));
    if (!invoice) {
      throw new NotFoundException({ code: FinanceErrors.INVOICE_NOT_FOUND, message: `Invoice ${invoiceId} not found` });
    }
    const ids = new Set((invoice.adjustments ?? []).flatMap((a) => (a.source === 'credit_note' && a.refId ? [a.refId] : [])));
    return { items: await Promise.all([...ids].map((id) => this.history(schoolId, id, context))) };
  }

  private async auditRows(client: any, schoolId: string, creditNoteId: string, context: RequestContext): Promise<LedgerAuditEntity[]> {
    const rows: LedgerAuditEntity[] = [];
    let startKey: Record<string, any> | undefined;
    do {
      const page = await this.dynamoDBClient.query<LedgerAuditEntity>(
        client,
        context.tenantId,
        ledgerAuditKeyPrefix('CREDIT_NOTE', creditNoteId),
        'schoolId = :schoolId',
        { ':schoolId': schoolId },
        undefined,
        100,
        startKey,
      );
      rows.push(...page.items);
      startKey = page.hasMore ? decodeCursor(page.lastEvaluatedKey) : undefined;
    } while (startKey);
    return rows;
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
   * FIN-5.11 — apply part or all of a credit note to one of its student's
   * invoices. The invoice's charge comes down through FIN-5.5's transaction
   * (`amountCredited += amount`, a NEGATIVE-debit ledger `adjustment`, the
   * account, `invoice.charge_adjusted`), and the note's balance comes down in
   * the same write, with its own `credit_note.applied` audit row. Payments
   * respect `amountCredited`, so a later payment no longer erases the credit.
   *
   * Only a note created for one of the create reasons (creditNoteCreateTypeEnum)
   * applies, between its effectiveDate and expiryDate (the school's today), in
   * the invoice's currency. Off unless FINANCE_CHARGE_ADJUSTMENTS_ENABLED is "true": 404
   * CHARGE_ADJUSTMENTS_DISABLED, as for a charge adjustment.
   */
  async apply(
    schoolId: string,
    creditNoteId: string,
    dto: ApplyCreditNoteDto,
    context: RequestContext,
  ): Promise<CreditNote> {
    if (!(await financeSwitchOn('finChargeAdjustments', context.tenantId))) {
      this.logger.warn(
        `apply refused (disabled): creditNote=${creditNoteId} invoice=${dto.invoiceId} ` +
          `school=${schoolId} user=${context.userId}`,
      );
      throw new NotFoundException({
        code: FinanceErrors.CHARGE_ADJUSTMENTS_DISABLED,
        message: 'Applying a credit note to an invoice is not enabled. Credit notes can still be created, viewed and cancelled.',
      });
    }

    const hash = requestHash({ creditNoteId, invoiceId: dto.invoiceId, amount: dto.amount });
    const replayed = await this.replayApply(schoolId, dto.idempotencyKey, hash, context);
    if (replayed) return replayed;

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const noteKey = EntityKeyBuilder.creditNote(schoolId, creditNoteId);
    const note = await this.dynamoDBClient.getItem<CreditNoteEntity>(client, context.tenantId, noteKey, { consistentRead: true });
    if (!note) {
      throw new NotFoundException({ code: FinanceErrors.CREDIT_NOTE_NOT_FOUND, message: `Credit note ${creditNoteId} not found` });
    }
    if (note.status !== 'active') {
      throw new BadRequestException({
        code: FinanceErrors.CREDIT_NOTE_NOT_ACTIVE,
        message: `Credit note ${creditNoteId} is ${note.status}; only an active credit note can be applied.`,
        params: { status: note.status },
      });
    }
    if (cmpMoney(dto.amount, note.remainingAmount) > 0) {
      throw new BadRequestException({
        code: FinanceErrors.CREDIT_NOTE_BALANCE_EXCEEDED,
        message: `The credit note has ${note.remainingAmount} left, less than ${dto.amount}.`,
        params: { amount: dto.amount, remainingAmount: note.remainingAmount },
      });
    }
    if (!APPLICABLE_TYPES.has(note.type)) {
      throw new BadRequestException({
        code: FinanceErrors.CREDIT_NOTE_TYPE_NOT_APPLICABLE,
        message: `A ${note.type} credit note cannot be applied to an invoice.`,
        params: { type: note.type },
      });
    }
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context));
    if (note.effectiveDate > today) {
      throw new BadRequestException({
        code: FinanceErrors.CREDIT_NOTE_NOT_EFFECTIVE,
        message: `Credit note ${creditNoteId} takes effect on ${note.effectiveDate}.`,
        params: { effectiveDate: note.effectiveDate, today },
      });
    }
    if (note.expiryDate && note.expiryDate < today) {
      throw new BadRequestException({
        code: FinanceErrors.CREDIT_NOTE_EXPIRED,
        message: `Credit note ${creditNoteId} expired on ${note.expiryDate}.`,
        params: { expiryDate: note.expiryDate, today },
      });
    }

    const { invoice, account } = await this.invoicesService.readAdjustableInvoice(
      schoolId,
      dto.invoiceId,
      dto.amount,
      context,
      (target) => {
        if (target.studentId !== note.studentId) {
          throw new BadRequestException({
            code: FinanceErrors.CREDIT_NOTE_STUDENT_MISMATCH,
            message: `Credit note ${creditNoteId} belongs to another student than invoice ${target.invoiceNumber}.`,
          });
        }
        if (target.currency !== note.currency) {
          throw new BadRequestException({
            code: FinanceErrors.CREDIT_NOTE_CURRENCY_MISMATCH,
            message: `Credit note ${creditNoteId} is in ${note.currency}; invoice ${target.invoiceNumber} is in ${target.currency}.`,
            params: { creditNoteCurrency: note.currency, invoiceCurrency: target.currency },
          });
        }
      },
    );

    const now = new Date().toISOString();
    const adjustment: InvoiceAdjustment = {
      id: uuid(),
      amount: dto.amount,
      reason: `Credit note (${note.type}): ${note.description}`,
      source: 'credit_note',
      refId: creditNoteId,
      createdAt: now,
      createdBy: context.userId,
    };
    const { items: adjustmentItems, credit } = await this.invoicesService.buildChargeAdjustmentItems(
      invoice,
      account,
      adjustment,
      { creditNoteId },
      context,
    );

    const remainingAmount = subMoney(note.remainingAmount, dto.amount);
    const status: CreditNoteEntity['status'] = cmpMoney(remainingAmount, 0) <= 0 ? 'applied' : 'active';
    const application = { invoiceId: invoice.invoiceId, amount: dto.amount, appliedAt: now };
    const items = [
      ...adjustmentItems,
      {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: noteKey },
          UpdateExpression:
            'SET remainingAmount = :remaining, #st = :status, gsi1sk = :gsi1sk, updatedAt = :now, updatedBy = :userId, '
            + '#v = #v + :one, appliedToInvoices = list_append(if_not_exists(appliedToInvoices, :emptyList), :application)',
          ExpressionAttributeValues: {
            ':remaining': remainingAmount,
            ':status': status,
            ':gsi1sk': `CREDIT_NOTE#${status}#${note.effectiveDate}`,
            ':now': now,
            ':userId': context.userId,
            ':one': 1,
            ':emptyList': [],
            ':application': [application],
            ':currentVersion': note.version,
            ':active': 'active',
          },
          ExpressionAttributeNames: { '#v': 'version', '#st': 'status' },
          ConditionExpression: '#v = :currentVersion AND #st = :active',
        },
      },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'credit_note.applied',
        subjectType: 'CREDIT_NOTE',
        subjectId: creditNoteId,
        schoolId,
        studentId: note.studentId,
        reason: note.description,
        amount: dto.amount,
        refs: { invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber, adjustmentId: adjustment.id },
        before: { status: note.status, remainingAmount: note.remainingAmount },
        after: { status, remainingAmount },
      }, context),
      {
        Put: {
          TableName: this.dynamoDBClient.getTableName(),
          Item: createAdjustmentIdempotencySentinel(context.tenantId, schoolId, {
            idempotencyKey: dto.idempotencyKey,
            invoiceId: invoice.invoiceId,
            adjustmentId: adjustment.id,
            creditNoteId,
            requestHash: hash,
            userId: context.userId,
          }) as unknown as Record<string, unknown>,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
    ];

    try {
      await this.dynamoDBClient.transactWrite(client, items);
    } catch (err: any) {
      if ((err?.name ?? '') !== 'TransactionCanceledException') throw err;
      const reasons = (err?.CancellationReasons as { Code?: string }[] | undefined) ?? [];
      if (reasons[items.length - 1]?.Code === 'ConditionalCheckFailed') {
        const again = await this.replayApply(schoolId, dto.idempotencyKey, hash, context);
        if (again) return again;
      }
      const detail = reasons.map((r, i) => `op_${i}=${r?.Code ?? 'OK'}`).join(', ');
      this.logger.warn({ action: 'credit_note.apply_cancelled', creditNoteId, invoiceId: invoice.invoiceId, schoolId, detail });
      throw new ConflictException({
        code: FinanceErrors.CONCURRENT_UPDATE,
        message: `Credit note apply rolled back: nothing was changed. Reasons: ${detail}. Please retry.`,
      });
    }

    this.invoicesService.afterChargeAdjusted(schoolId, invoice, adjustment, credit, context);
    this.auditLogger.log(
      AuditAction.CREDIT_NOTE_APPLIED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'CREDIT_NOTE', id: creditNoteId },
      { schoolId, invoiceId: invoice.invoiceId, amount: dto.amount, remainingAmount },
    );

    return creditNoteEntityToDto({
      ...note,
      remainingAmount,
      status,
      appliedToInvoices: [...(note.appliedToInvoices ?? []), application],
      version: note.version + 1,
      updatedAt: now,
    });
  }

  /**
   * The response for an apply key already used: the credit note as it stands
   * now. Checked before the note's status and balance, so a retry after the
   * note was spent still replays. The same key for another note, invoice or
   * amount, or a key a charge adjustment used, is refused.
   */
  private async replayApply(
    schoolId: string,
    idempotencyKey: string,
    hash: string,
    context: RequestContext,
  ): Promise<CreditNote | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sentinel = await this.dynamoDBClient.getItem<AdjustmentIdempotencySentinel>(
      client,
      context.tenantId,
      EntityKeyBuilder.adjustmentIdempotency(schoolId, idempotencyKey),
      { consistentRead: true },
    );
    if (!sentinel) return null;
    if (sentinel.requestHash !== hash || !sentinel.creditNoteId) {
      throw new ConflictException({
        code: FinanceErrors.IDEMPOTENCY_KEY_REUSED,
        message: 'This idempotency key already posted a different adjustment. Send a new key for a changed request.',
        params: { invoiceId: sentinel.invoiceId, adjustmentId: sentinel.adjustmentId },
      });
    }
    const note = await this.dynamoDBClient.getItem<CreditNoteEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.creditNote(schoolId, sentinel.creditNoteId),
      { consistentRead: true },
    );
    if (!note) return null;
    this.logger.log({
      action: 'credit_note.apply_idempotent_replay',
      schoolId,
      creditNoteId: sentinel.creditNoteId,
      invoiceId: sentinel.invoiceId,
      adjustmentId: sentinel.adjustmentId,
    });
    return creditNoteEntityToDto(note);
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

    await this.paperCheck?.withdraw(creditNoteId, context.tenantId);

    this.auditLogger.log(
      AuditAction.CREDIT_NOTE_CANCELLED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'CREDIT_NOTE', id: creditNoteId },
      { schoolId, previousStatus: entity.status, newStatus: 'cancelled' },
    );
  }
}
