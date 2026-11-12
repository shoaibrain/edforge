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
import { FinanceErrors } from '../common/errors/finance-errors';
import { localIsoDate } from '../common/utils/local-date.util';

const STATEMENT_PAGE_SIZE = 250;
/**
 * Every date decision below is a raw string comparison, so a malformed date is
 * not merely ugly — it silently produces a wrong statement. `?to=2026-11-9`
 * (unpadded) compares GREATER than `2026-11-10`, so it would widen the key
 * range and fold later activity into the period. Validate at the boundary
 * instead of trusting the caller.
 */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATEMENT_MAX_PAGES = 20;

/** Sorts strictly after every `LEDGER#{date}#{uuid}` for the same date. */
function afterDateKey(date: string): string {
  return `LEDGER#${date}~`;
}

/** Sorts at or before every `LEDGER#{date}#{uuid}`. */
const LEDGER_RANGE_START = 'LEDGER#';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function firstOfMonth(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function cents(n: number): number {
  return Math.round(n * 100);
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function byTimeWritten(a: LedgerEntryEntity, b: LedgerEntryEntity): number {
  return (
    compareText(a.date, b.date) ||
    compareText(a.createdAt ?? '', b.createdAt ?? '') ||
    (a.seq ?? 0) - (b.seq ?? 0) ||
    compareText(a.entryId, b.entryId)
  );
}

/** Older entries carry no `seq`, so entries of one transaction can share a timestamp. */
function writtenTogether(a: LedgerEntryEntity, b: LedgerEntryEntity): boolean {
  return a.date === b.date && a.createdAt === b.createdAt && a.seq === undefined && b.seq === undefined;
}

/**
 * Entries that share a timestamp, put back in the order their stored balances
 * were written in: each starts at the balance the one before it left. A void of
 * a payment on a written-off invoice writes `credit: -X` then `debit: -X`; read
 * the other way round the balance dips below where it ever was.
 */
function chainedByBalance(group: LedgerEntryEntity[], start: number): LedgerEntryEntity[] {
  const remaining = [...group];
  const ordered: LedgerEntryEntity[] = [];
  let balance = start;
  const before = (e: LedgerEntryEntity) => cents(e.balance - e.debit + e.credit);
  while (remaining.length > 0) {
    let next = remaining.findIndex((e) => before(e) === cents(balance));
    if (next < 0) {
      next = remaining.findIndex(
        (e) => !remaining.some((other) => other !== e && cents(other.balance) === before(e)),
      );
    }
    const [entry] = remaining.splice(Math.max(next, 0), 1);
    ordered.push(entry);
    balance = entry.balance;
  }
  return ordered;
}

/**
 * Ledger entries in the order they were written. The index returns a day in
 * uuid order (`LEDGER#{date}#{uuid}`). Entries carry the time they were written
 * and, since one transaction stamps one time, their place in it (`seq`). Older
 * entries of one transaction may share a millisecond with no `seq`; those are
 * ordered by their stored balances.
 */
function inWriteOrder(entries: LedgerEntryEntity[], openingBalance: number): LedgerEntryEntity[] {
  const sorted = [...entries].sort(byTimeWritten);
  const ordered: LedgerEntryEntity[] = [];
  for (let i = 0; i < sorted.length; ) {
    let end = i + 1;
    while (end < sorted.length && writtenTogether(sorted[i], sorted[end])) end++;
    const start = ordered.length > 0 ? ordered[ordered.length - 1].balance : openingBalance;
    ordered.push(...(end - i > 1 ? chainedByBalance(sorted.slice(i, end), start) : sorted.slice(i, end)));
    i = end;
  }
  return ordered;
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
   * **Where the numbers come from.** Every figure is summed forward from the
   * ledger, which is the one source:
   *
   *     previousBalance = Σ(debit − credit) dated before `from`
   *     closingBalance  = previousBalance + periodCharges − periodPayments
   *
   * `account.balance` is a cached projection of that same sum, so it is
   * cross-checked below but is never an input — `sumBefore` has the why.
   *
   * Lines are in the order they were written (`inWriteOrder`). Summed forward
   * in the index's uuid order, a day with a payment read before its invoice
   * shows a running balance far below zero.
   *
   * Each line's displayed balance is recomputed forward from
   * `previousBalance` rather than read off the entry, so the column agrees
   * with the figures above it whatever the stored balances say.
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
          code: FinanceErrors.STATEMENT_INVALID_PERIOD,
          message: `Statement '${field}' must be an ISO date (YYYY-MM-DD); got '${value}'.`,
        });
      }
    }

    const today = await this.schoolToday(context);
    const to = options.to ?? today;
    const from = options.from ?? firstOfMonth(to);
    if (from > to) {
      throw new BadRequestException({
        code: FinanceErrors.STATEMENT_INVALID_PERIOD,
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
    const before = await this.sumBefore(client, partition, accountId, from);

    const periodCharges = round2(entries.reduce((s, e) => s + e.debit, 0));
    const periodPayments = round2(entries.reduce((s, e) => s + e.credit, 0));

    // Built FORWARD from the ledger, never backwards from `account.balance`.
    const previousBalance = before.delta;
    const closingBalance = round2(previousBalance + periodCharges - periodPayments);

    const complete = !truncated && before.complete;

    // The ledger and the account row are kept in lockstep by construction:
    // every balance mutation is a TransactWriteItems that also writes its
    // ledger entries, with `newBalance = balance + Σ(debit − credit)`. So for
    // a statement running through today, the ledger-derived closing balance
    // must equal `account.balance`. A mismatch is either GSI read lag (benign,
    // and self-correcting within seconds) or a balance that moved without a
    // matching ledger row — a real defect. Surface it instead of reconciling
    // it: the statement is self-consistent either way, and quietly papering
    // over the second case is exactly how it would stay hidden.
    if (complete && to >= today && Math.abs(closingBalance - account.balance) > 0.01) {
      this.logger.warn(
        `getStatement: ledger-derived closing ${closingBalance} != account.balance ` +
          `${account.balance} (account=${accountId}) — GSI read lag, or a balance ` +
          `mutation with no matching ledger entry`,
      );
    }

    let running = previousBalance;
    const lines: StatementLine[] = inWriteOrder(entries, previousBalance).map((e) => {
      running = round2(running + e.debit - e.credit);
      return {
        date: e.date,
        entryType: e.entryType,
        referenceId: e.referenceId,
        description: e.description,
        debit: e.debit,
        credit: e.credit,
        balance: running,
        entryId: e.entryId,
        createdAt: e.createdAt,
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
      // An incomplete pre-period sweep understates `previousBalance`, and
      // closing is built forward from it, so the unread remainder shifts every
      // figure. That is a worse lie than a short `lines` array, so it counts
      // as truncated too.
      truncated: !complete,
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
   * Σ(debit − credit) over every entry dated strictly before `from` — i.e.
   * `previousBalance`, summed from the ledger rather than derived from
   * `account.balance`.
   *
   * **Why not use `account.balance`.** The account row and GSI2 are two read
   * domains with independent staleness: a non-consistent `GetItem` on the main
   * table, and an index that can never be read consistently at all. Deriving
   * `previousBalance` as a residual of the two
   * (`account.balance − afterPeriod − period`) meant any disagreement between
   * them was silently absorbed into it — and the
   * `previous + charges − payments === closing` identity could not detect
   * that, because it was a tautology of how the residual was computed. The
   * common case is the worst one: printing a statement at the counter seconds
   * after taking a payment, when one source has the credit and the other does
   * not. The family is then handed a document that is wrong by exactly the
   * amount they just paid.
   *
   * Summing from the ledger gives three things:
   *   - **One read domain.** If the index lags, the whole document is simply
   *     "as of" slightly earlier — self-consistent, not wrong.
   *   - **Order independence.** Addition commutes, so the intra-day uuid
   *     ordering of `LEDGER#{date}#{uuid}` stops mattering and no stored
   *     per-entry running balance is trusted.
   *   - **No post-period query.** The closing balance is built forward from
   *     here, so entries after `to` are never read — one less query, and the
   *     partial-sum hazard that walk carried is gone with it.
   *
   * This is sound because the ledger is complete by construction: both balance
   * mutation sites write their ledger entries in the SAME `TransactWriteItems`
   * as the account update, so `account.balance ≡ Σ(debit − credit)` always.
   *
   * Cost is the pre-period history — one bounded range on one partition, tens
   * of rows per student per year at school volumes. If an account ever grows
   * long enough for that to matter, the remedy is a periodic balance-snapshot
   * entry to anchor from, not a return to mixing sources.
   */
  private async sumBefore(
    client: DynamoDBDocumentClient,
    partition: string,
    accountId: string,
    from: string,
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
        // Upper bound is `LEDGER#{from}` with no `#uuid`, so it sorts BEFORE
        // every entry dated `from` and those are correctly excluded.
        { lower: LEDGER_RANGE_START, upper: `LEDGER#${from}` },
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
      `getStatement: pre-period history exceeded ${STATEMENT_MAX_PAGES} pages for ` +
        `account=${accountId} from=${from} — previous balance is incomplete; ` +
        `statement marked truncated`,
    );
    return { delta: round2(delta), complete: false };
  }

  /**
   * Today in the school's timezone, so the default period ends on the same
   * day the ledger dates its entries by. Falls back to the UTC day when
   * identity cannot say.
   */
  private async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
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
