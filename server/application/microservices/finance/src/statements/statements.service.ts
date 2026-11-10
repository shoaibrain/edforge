import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PdfLogoOptimizerService } from '../common/services/pdf-logo-optimizer.service';
import { resolvePrimaryLocale } from '../common/services/pdf-locale.util';
import { renderStatementToPdfBuffer } from './statement-pdf.renderer';
import type { StatementTemplateConfig } from '@aibrains/pdf-renderer';
import { GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { LedgerEntryEntity } from '../common/entities/ledger-entry.entity';
import { FALLBACK_DEFAULTS } from '@aibrains/shared-types';
import type { AccountStatement, StatementLine } from '@aibrains/shared-types';

const STATEMENT_PAGE_SIZE = 250;
/**
 * Every date decision below is a raw string comparison, so a malformed date is
 * not merely ugly — it silently produces a wrong statement. `?to=2026-11-9`
 * (unpadded) compares GREATER than `2026-11-10`, which would skip the
 * post-period query and report today's balance as a past period's closing
 * balance. Validate at the boundary instead of trusting the caller.
 */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATEMENT_MAX_PAGES = 20;

/** Sorts strictly after every `LEDGER#{date}#{uuid}` for the same date. */
function afterDateKey(date: string): string {
  return `LEDGER#${date}~`;
}

/** Sorts after every `LEDGER#…` row and before the next entity type. */
const LEDGER_RANGE_END = 'LEDGER#~';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function firstOfMonth(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/**
 * Statement of account — "what does this family owe in total?"
 *
 * A statement **restates**; it never re-charges. EdForge bills open-item:
 * issuing an invoice posts a ledger debit and moves `account.balance`,
 * payments are allocated to a named invoice, and the duplicate guard is
 * scoped per (student, period, fee). Folding arrears into a new invoice
 * would post a second debit for money already debited, and leave two
 * documents demanding the same rupees. So the arrears live here, on a
 * document that reports — while the original invoices remain the things
 * that are actually owed and actually get paid.
 */
@Injectable()
export class StatementsService {
  private readonly logger = new Logger(StatementsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly studentAccountsService: StudentAccountsService,
    private readonly identityClient: IdentityClientService,
    private readonly pdfLogoOptimizer: PdfLogoOptimizerService,
  ) {}

  /**
   * Build a statement for `[from, to]` (inclusive).
   *
   * **Where the numbers come from.** `account.balance` is the authoritative
   * receivable — it is moved atomically in the same `TransactWriteItems` as
   * every ledger entry. So rather than trusting any single entry's stored
   * running balance, the statement works backwards from that one number:
   *
   *     closingBalance  = account.balance − (activity dated after `to`)
   *     previousBalance = closingBalance  − (activity within the period)
   *
   * Each line's displayed balance is then recomputed forward from
   * `previousBalance`. That matters because the ledger's sort key is
   * `LEDGER#{date}#{uuid}`: entries sharing a date come back in uuid order,
   * which need not be the order they were written, so their *stored*
   * running balances can read out of sequence within a day. Recomputing
   * makes the column monotonic and the statement internally consistent.
   */
  async getStatement(
    schoolId: string,
    accountId: string,
    context: RequestContext,
    options: { from?: string; to?: string } = {},
  ): Promise<AccountStatement> {
    const account = await this.studentAccountsService.getByAccountId(
      schoolId,
      accountId,
      context,
    );

    for (const [field, value] of [
      ['from', options.from],
      ['to', options.to],
    ] as const) {
      if (value !== undefined && !ISO_DATE.test(value)) {
        throw new BadRequestException({
          errorCode: 'STATEMENT_INVALID_PERIOD',
          message: `Statement '${field}' must be an ISO date (YYYY-MM-DD); got '${value}'.`,
        });
      }
    }

    const to = options.to ?? todayIso();
    const from = options.from ?? firstOfMonth(to);
    if (from > to) {
      throw new BadRequestException({
        errorCode: 'STATEMENT_INVALID_PERIOD',
        message: `Statement period start (${from}) must be on or before its end (${to}).`,
      });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const partition = GSIKeyBuilder.studentScope(context.tenantId, account.studentId);

    const { entries, truncated } = await this.entriesFrom(
      client,
      partition,
      accountId,
      from,
      to,
    );

    // Entries dated after the period only exist for a historical statement;
    // for the common "up to today" case there is nothing to subtract and the
    // query is skipped entirely.
    const after =
      to >= todayIso()
        ? { delta: 0, complete: true }
        : await this.deltaAfter(client, partition, accountId, to);
    const afterDelta = after.delta;

    const periodCharges = round2(entries.reduce((s, e) => s + e.debit, 0));
    const periodPayments = round2(entries.reduce((s, e) => s + e.credit, 0));

    const closingBalance = round2(account.balance - afterDelta);
    const previousBalance = round2(closingBalance - (periodCharges - periodPayments));

    let running = previousBalance;
    const lines: StatementLine[] = entries.map((e) => {
      running = round2(running + e.debit - e.credit);
      return {
        date: e.date,
        entryType: e.entryType,
        referenceId: e.referenceId,
        description: e.description,
        debit: e.debit,
        credit: e.credit,
        balance: running,
      };
    });

    const [enrichment, currency] = await Promise.all([
      this.resolveStudent(schoolId, account.studentId, context),
      this.resolveCurrency(context),
    ]);

    return {
      accountId: account.id,
      studentId: account.studentId,
      schoolId: account.schoolId,
      studentName: account.studentName,
      currency,
      ...(enrichment.fullName ? { studentFullName: enrichment.fullName } : {}),
      ...(enrichment.gradeLevel ? { gradeLevel: enrichment.gradeLevel } : {}),
      periodFrom: from,
      periodTo: to,
      previousBalance,
      lines,
      periodCharges,
      periodPayments,
      closingBalance,
      ...(account.openingBalanceRemaining != null
        ? { openingBalanceRemaining: account.openingBalanceRemaining }
        : {}),
      // An incomplete post-period sweep makes `closingBalance` — and so every
      // other figure derived from it — wrong by the unread remainder. That is
      // a worse lie than a short `lines` array, so it counts as truncated too.
      truncated: truncated || !after.complete,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Render the statement as a PDF.
   *
   * Mirrors `InvoicesService.getPdf`: branding and template are fetched in
   * parallel, branding failures degrade to an unbranded render rather than
   * failing the request, and the logo is optimized before embedding (an
   * unoptimized 2000x2000 school logo turns a ~200 KB PDF into ~1.8 MB).
   */
  async getStatementPdf(
    schoolId: string,
    accountId: string,
    context: RequestContext,
    options: { from?: string; to?: string } = {},
  ): Promise<{ buffer: Buffer; statement: AccountStatement }> {
    const statement = await this.getStatement(schoolId, accountId, context, options);

    const brandingPromise = this.identityClient
      .getBranding(schoolId, context)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `getStatementPdf: branding fetch failed schoolId=${schoolId}: ` +
            `${message.slice(0, 200)} — rendering without branding`,
        );
        return { branding: null, urls: undefined };
      });

    // DEPLOY COUPLING: identity validates this docType against the SAME
    // descriptor registry in @aibrains/pdf-renderer, so identity's bundle must
    // ship with finance's. If finance deploys alone, identity 400s on
    // 'FEE_STATEMENT' — and `getCurrentTemplate` only falls back to descriptor
    // defaults on 5xx, so a 400 is rethrown and every statement PDF 500s.
    // `scripts/deploy.sh` builds all three bundles each run; a hotswap or a
    // finance-only deploy does not.
    const templatePromise = this.identityClient.getCurrentTemplate(
      schoolId,
      'FEE_STATEMENT',
      context,
      { fallbackArchetype: 'PABSON' },
    );

    const schoolNamePromise = this.identityClient
      .getSchoolName(schoolId, context)
      .catch(() => null);

    const [brandingResult, templateResponse, schoolName] = await Promise.all([
      brandingPromise,
      templatePromise,
      schoolNamePromise,
    ]);

    const templateConfig =
      templateResponse.templateConfig as unknown as StatementTemplateConfig;

    const optimizedLogoSrc = await this.pdfLogoOptimizer.optimize(
      brandingResult.urls?.logo,
    );
    const urls = brandingResult.urls
      ? { ...brandingResult.urls, logo: optimizedLogoSrc }
      : undefined;

    const buffer = await renderStatementToPdfBuffer({
      statement,
      schoolName: schoolName ?? '',
      branding: brandingResult.branding,
      urls,
      templateConfig,
      locale: resolvePrimaryLocale(templateConfig.labelLanguages),
    });

    this.logger.log(
      JSON.stringify({
        event: 'pdf_generated',
        docType: 'FEE_STATEMENT',
        schoolId,
        accountId,
        periodFrom: statement.periodFrom,
        periodTo: statement.periodTo,
        userId: context.userId,
        tenantId: context.tenantId,
        sizeBytes: buffer.length,
        templateSource: templateResponse.source,
      }),
    );

    return { buffer, statement };
  }

  /**
   * Ledger entries within `[from, to]`, oldest first.
   *
   * **The key range must be bounded at BOTH ends.** GSI2 is an overloaded
   * index: a student's partition holds LEDGER, PAYMENT, INVOICE, CREDIT_NOTE,
   * BILLING_ACCOUNT and AGREEMENT rows, keyed `{entityType}#{date}`. A lower
   * bound alone does not stay inside one entity type — `PAYMENT#…` sorts
   * after `LEDGER#…` (P > L), so an unbounded `>= 'LEDGER#{from}'` sweeps in
   * every payment row the student has ever made, of any date. Those rows even
   * pass a `studentAccountId` filter, because payments carry that attribute
   * too; they then arrive here as ledger entries with no `date`, `debit` or
   * `credit`, and the period totals become NaN.
   *
   * So the walk uses a BETWEEN over `LEDGER#{from}` … `LEDGER#{to}~`, with the
   * entity type also asserted in the filter as defence in depth. The trailing
   * `~` sorts after every `LEDGER#{to}#{uuid}`, so same-day entries are
   * included.
   */
  private async entriesFrom(
    client: DynamoDBDocumentClient,
    partition: string,
    accountId: string,
    from: string,
    to: string,
  ): Promise<{ entries: LedgerEntryEntity[]; truncated: boolean }> {
    const entries: LedgerEntryEntity[] = [];
    let cursor: Record<string, any> | undefined;

    for (let page = 0; page < STATEMENT_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<LedgerEntryEntity>(
        client,
        'GSI2',
        partition,
        undefined,
        'eq',
        'studentAccountId = :accountId AND entityType = :entityType',
        { ':accountId': accountId, ':entityType': 'LEDGER_ENTRY' },
        undefined,
        STATEMENT_PAGE_SIZE,
        true,
        cursor,
        { lower: `LEDGER#${from}`, upper: afterDateKey(to) },
      );

      for (const entry of result.items) {
        if (entry.date > to) {
          return { entries, truncated: false };
        }
        entries.push(entry);
      }

      if (!result.lastEvaluatedKey) {
        return { entries, truncated: false };
      }
      cursor = JSON.parse(
        Buffer.from(result.lastEvaluatedKey, 'base64').toString('utf8'),
      );
    }

    this.logger.warn(
      `getStatement: period activity exceeded ${STATEMENT_MAX_PAGES} pages for account=${accountId} ` +
        `from=${from} to=${to} — statement marked truncated`,
    );
    return { entries, truncated: true };
  }

  /**
   * Net (debit − credit) of everything dated after `to`.
   *
   * Returns `complete: false` when the walk hits its page ceiling. The caller
   * must not treat a partial delta as a number: `closingBalance` is derived by
   * subtracting it from `account.balance`, so an unread remainder silently
   * shifts every figure on the statement.
   */
  private async deltaAfter(
    client: DynamoDBDocumentClient,
    partition: string,
    accountId: string,
    to: string,
  ): Promise<{ delta: number; complete: boolean }> {
    let delta = 0;
    let cursor: Record<string, any> | undefined;

    for (let page = 0; page < STATEMENT_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<LedgerEntryEntity>(
        client,
        'GSI2',
        partition,
        undefined,
        'eq',
        'studentAccountId = :accountId AND entityType = :entityType',
        { ':accountId': accountId, ':entityType': 'LEDGER_ENTRY' },
        undefined,
        STATEMENT_PAGE_SIZE,
        true,
        cursor,
        // Upper bound keeps the sweep inside LEDGER rows; see entriesFrom.
        { lower: afterDateKey(to), upper: LEDGER_RANGE_END },
      );

      for (const entry of result.items) {
        delta += entry.debit - entry.credit;
      }

      if (!result.lastEvaluatedKey) {
        return { delta: round2(delta), complete: true };
      }
      cursor = JSON.parse(
        Buffer.from(result.lastEvaluatedKey, 'base64').toString('utf8'),
      );
    }

    this.logger.warn(
      `getStatement: post-period activity exceeded ${STATEMENT_MAX_PAGES} pages for ` +
        `account=${accountId} to=${to} — closing balance is incomplete; statement marked truncated`,
    );
    return { delta: round2(delta), complete: false };
  }

  /**
   * The tenant's default currency. `getWorkspaceSettings` is already
   * fail-soft (returns null rather than throwing), so an identity outage
   * costs the correct currency code, not the statement. The fallback is the
   * canonical one from shared-types — never a hardcoded country guess.
   */
  private async resolveCurrency(context: RequestContext): Promise<string> {
    const settings = await this.identityClient.getWorkspaceSettings(context);
    return settings?.regional?.defaultCurrency ?? FALLBACK_DEFAULTS.defaultCurrency;
  }

  /**
   * Authoritative name + grade from academics. The directory read is
   * TTL-cached per (tenant, school); a failure degrades to the account's
   * denormalized `studentName` rather than failing the statement.
   */
  private async resolveStudent(
    schoolId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<{ fullName?: string; gradeLevel?: string }> {
    try {
      const directory = await this.identityClient.getStudentDirectoryBySchool(
        schoolId,
        context,
      );
      return directory.get(studentId) ?? {};
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `getStatement: student directory lookup failed schoolId=${schoolId}: ` +
          `${message.slice(0, 200)} — rendering with the account's stored name`,
      );
      return {};
    }
  }
}
