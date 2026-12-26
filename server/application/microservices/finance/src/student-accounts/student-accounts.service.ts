import { financeFlagOn } from '../common/flags/finance-flags';
import { addMoney, cmpMoney, subMoney } from '../common/utils/money';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { YearDuesProposal, YearDuesQuery } from '@aibrains/shared-types';
import { yearDuesProposal } from './year-dues';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { IdentityClientService, type StudentDirectoryEntry } from '../common/services/identity-client.service';
import {
  BillingAccountEntity,
  BillingAccountLookupEntity,
  createBillingAccountEntity,
  createBillingAccountLookupEntity,
} from '../common/entities/billing-account.entity';
import { LedgerEntryEntity, createLedgerEntryEntity } from '../common/entities/ledger-entry.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  decodeCursor,
  encodeCursor,
} from '../common/entities/base.entity';
import { inWriteOrder } from '../common/utils/ledger-order.util';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { assertConcessionApprover } from '../common/utils/concession-approver';
import { billingAccountEntityToDto } from '../common/mappers/billing-account.mapper';
import { clampLimit, searchTerm, localIsoDate } from '@app/common-utils';
import { decodeWalk, encodeWalk, matchStudents, resumeAt, searchableStudents } from '../common/search/finance-search';
import {
  ACCOUNT_VIEW_FILTERS, buildAccountFacts, matchesAccountView, sortAccountFacts, summarizeFacts,
  type AccountFacts, type AccountViewQuery, type AccountViewSort,
} from './account-report';
import { followUpOf, medianOwed } from './follow-up';
import { reminderOf } from './reminder';
import { readSchoolPlanRows } from '../instalment-plans/instalment-plans.service';
import { paidThroughOf } from '../common/metrics/finance-definitions';
import { checkBalanceRows, openingBalanceImportResult, sameMoney } from './opening-balance-import';
import { assertStudentConfirmedInSchool } from '../common/utils/student-school';
import type { OpeningBalanceImportDto, OpeningBalanceImportResultDto } from '@aibrains/shared-types';
import { plansOf } from '../instalment-plans/plan-view';
import type { InstalmentPlanView } from '@aibrains/shared-types';
import type { InstalmentPlanEntity } from '../common/entities/instalment-plan.entity';
import { readSchoolNotes } from '../collection-notes/collection-notes.service';
import { collectionOf, type StudentCollection } from '../collection-notes/promise-state';
import type { CollectionNoteEntity } from '../common/entities/collection-note.entity';
import type { BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import { openInvoiceTotals, readOpenInvoices, readStudentBills, type OpenInvoiceTotals } from './open-invoices';
import type {
  BillingAccount,
  StudentAccountsSort,
  StudentAccountSummary,
  StudentLedgerEntry,
  LedgerEntryType,
} from '@aibrains/shared-types';

/**
 * Page size and ceiling for the school-wide account summary scan.
 * 40 pages x 250 = 10,000 accounts, comfortably above any single
 * school's roll; past that the response is flagged `truncated`.
 */
/** Matched students read per BatchGetItem, and at most per searched page (then a cursor). */
const ACCOUNT_SEARCH_CHUNK = 100;
const ACCOUNT_SEARCH_MAX_EXAMINED = 500;
const RANKED_DEFAULT_LIMIT = 20;
const RANKED_MAX_LIMIT = 100;

export interface StudentAccountListOptions {
  studentId?: string;
  /** Student name (any part) or student number; case- and diacritic-insensitive. */
  search?: string;
  hasOutstandingBalance?: boolean;
  enrollment?: EnrollmentFilter;
  limit?: number;
  cursor?: string;
  /** Rank the accounts with overdue invoices instead of paging the school; see `studentAccountsListQuerySchema`. */
  sort?: StudentAccountsSort;
  minDaysLate?: number;
  include?: 'payerContact';
  /** #2673: an academic year id; adds each row's class section letter (flag `finPageReads`). */
  classSectionYear?: string;
  /** #1495 filters; any of them (or sort owed / name / lastPayment) serves the list from every account, sorted in memory. */
  late?: boolean;
  over60?: boolean;
  previousDues?: boolean;
  gradeLevel?: string;
  familyId?: string;
  onAgreement?: boolean;
  neverPaid?: boolean;
  /** Every matching account in one answer, for a server read that needs them all; no query parameter sets it. */
  unpaged?: boolean;
}

const VIEW_SORTS = new Set<string>(['owed', 'name', 'lastName', 'lastPayment', 'followUp']);
const VIEW_PAGE_SIZE = 50;
const VIEW_MAX_PAGE_SIZE = 200;

/** Whether the list needs the school's accounts and open invoices together (filters, or a sort the name index cannot give). */
export function usesAccountView(o: StudentAccountListOptions): boolean {
  return ACCOUNT_VIEW_FILTERS.some((k) => o[k] !== undefined && o[k] !== false) || (!!o.sort && VIEW_SORTS.has(o.sort));
}

export interface StudentAccountListResult {
  items: BillingAccount[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
  partial?: boolean;
  sort?: StudentAccountsSort;
}

/** Highest first by `sort`, then by the other key, then studentId. */
export function compareRanked(sort: StudentAccountsSort) {
  const key = (t: OpenInvoiceTotals) =>
    sort === 'daysLate' ? [t.daysLate ?? 0, t.overdueAmount] : [t.overdueAmount, t.daysLate ?? 0];
  return ([aId, a]: [string, OpenInvoiceTotals], [bId, b]: [string, OpenInvoiceTotals]): number => {
    const [a1, a2] = key(a);
    const [b1, b2] = key(b);
    return b1 - a1 || b2 - a2 || (aId < bId ? -1 : aId > bId ? 1 : 0);
  };
}
/** `enrollment` on the account list and summary: only students the roster has as active. */
export type EnrollmentFilter = 'active';

/** Whether the school's roster has the student as active; a student missing from it is not. */
export function isEnrolled(directory: ReadonlyMap<string, StudentDirectoryEntry>, studentId: string): boolean {
  return directory.get(studentId)?.status === 'active';
}

const SUMMARY_SCAN_PAGE_SIZE = 250;
const SUMMARY_SCAN_MAX_PAGES = 40;

/** Reads past a full page to finish its last day before a day is split. */
const LEDGER_DAY_MAX_PAGES = 10;

/**
 * Keep only an ExclusiveStartKey that matches GSI2's key schema. A cursor
 * minted before the ledger read moved to the index lacks `gsi2pk`/`gsi2sk`.
 * GSI2-specific on purpose — do not reuse it for a GSI1 read, whose cursors
 * carry `gsi1pk`/`gsi1sk` and would all be discarded.
 */
function gsi2Cursor(
  cursor: Record<string, any> | undefined,
): Record<string, any> | undefined {
  if (!cursor) return undefined;
  return cursor.gsi2pk && cursor.gsi2sk ? cursor : undefined;
}

/** Where a GSI2 read resumes after this entry. */
function indexKey(e: LedgerEntryEntity): Record<string, string> {
  return { tenantId: e.tenantId, entityKey: e.entityKey, gsi2pk: e.gsi2pk, gsi2sk: e.gsi2sk };
}

@Injectable()
export class StudentAccountsService {
  private readonly logger = new Logger(StudentAccountsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  /** #1944 ROLL-3: unpaid dues per student on the year being closed. Reads only. */
  yearDues(schoolId: string, context: RequestContext, query: YearDuesQuery): Promise<YearDuesProposal> {
    return yearDuesProposal(this.dynamoDBClient, context, schoolId, query);
  }

  /**
   * Get or create a billing account for a student at a school.
   * Ensures exactly one account per student per school.
   */
  async getOrCreate(
    schoolId: string,
    studentId: string,
    studentName: string,
    context: RequestContext,
  ): Promise<BillingAccountEntity> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.billingAccount(schoolId, studentId);

    const existing = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (existing) {
      // Backfill empty student name if a non-empty name is now available
      if ((!existing.studentName || existing.studentName.trim() === '') && studentName && studentName.trim() !== '') {
        try {
          const updatedGsi1sk = GSIKeyBuilder.entitySort('BILLING_ACCOUNT', studentName.toUpperCase());
          await this.dynamoDBClient.updateItem(
            client,
            context.tenantId,
            entityKey,
            'SET studentName = :name, gsi1sk = :gsi1sk, updatedAt = :now',
            {
              ':name': studentName,
              ':gsi1sk': updatedGsi1sk,
              ':now': new Date().toISOString(),
            },
          );
          existing.studentName = studentName;
          existing.gsi1sk = updatedGsi1sk;
        } catch (err: any) {
          this.logger.warn(`Failed to backfill student name for ${studentId}: ${err.message}`);
        }
      }
      return existing;
    }

    const entity = createBillingAccountEntity(
      context.tenantId,
      schoolId,
      studentId,
      studentName,
      context.userId,
    );

    // Sprint C2.T3: write the canonical BillingAccount AND the
    // ACCOUNT#<accountId> mirror row in a single transaction. The mirror row
    // gives `getByAccountId` an O(1) GetItem path (replacing the GSI1 +
    // accountId-filter scan) and lets Sprint C2.T4 include the account
    // lookup as a transactional pre-condition for atomic payment writes.
    const lookupEntity = createBillingAccountLookupEntity(
      context.tenantId,
      entity.accountId,
      schoolId,
      studentId,
      context.userId,
    );

    const tableName = this.dynamoDBClient.getTableName();
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Put: {
            TableName: tableName,
            Item: entity,
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        },
        {
          Put: {
            TableName: tableName,
            Item: lookupEntity,
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        },
      ]);
    } catch (error: any) {
      // TransactionCanceledException covers both the BillingAccount race
      // (someone else won) and the rare case where the mirror row already
      // exists (e.g. backfill landed mid-flight). In either case the
      // canonical BillingAccount key is the source of truth — fetch it.
      const errorName = error?.name ?? '';
      if (errorName === 'TransactionCanceledException' || errorName === 'ConditionalCheckFailedException') {
        const justCreated = await this.dynamoDBClient.getItem<BillingAccountEntity>(
          client,
          context.tenantId,
          entityKey,
        );
        if (justCreated) return justCreated;
      }
      throw error;
    }

    return entity;
  }

  /**
   * Read-time enrichment from academics.
   *
   * `studentName` on the row is a snapshot written as
   * `firstName + ' ' + lastName` at account creation — it drops middle names
   * and never follows a later edit of the student record — and the entity
   * carries no grade at all. One directory call resolves both.
   *
   * Fail-soft: an empty directory (academics unreachable) leaves the
   * snapshots untouched rather than blanking names out of the list.
   */
  private async enrichWithStudentDirectory(
    items: BillingAccount[],
    schoolId: string,
    context: RequestContext,
  ): Promise<BillingAccount[]> {
    if (items.length === 0) return items;
    const directory = await this.identityClient.getStudentDirectoryBySchool(
      schoolId,
      context,
    );
    if (directory.size === 0) return items;
    return items.map(account => {
      const entry = directory.get(account.studentId);
      if (!entry) return account;
      return {
        ...account,
        studentFullName: entry.fullName ?? account.studentFullName,
        gradeLevel: entry.gradeLevel ?? account.gradeLevel,
        ...(entry.status ? { studentStatus: entry.status } : {}),
        ...(entry.studentNumber ? { studentNumber: entry.studentNumber } : {}),
      };
    });
  }

  /**
   * #1612 — each account's `overdueAmount` (the part of its open invoices
   * past due today, school day) and `openInvoiceCount`. Previous dues are
   * not invoices and stay in `openingBalanceRemaining`. Fail-soft: a failed
   * or ceilinged read leaves both out rather than reporting zero.
   */
  private async withOpenInvoices(
    items: BillingAccount[],
    schoolId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    studentId?: string,
  ): Promise<BillingAccount[]> {
    if (items.length === 0) return items;
    try {
      const [rows, timeZone] = await Promise.all([
        readOpenInvoices(this.dynamoDBClient, client, context, schoolId, studentId),
        this.identityClient.getTenantTimezone(context).catch(() => null),
      ]);
      if (!rows) {
        this.logger.warn(`list: open invoices of school ${schoolId} past the read ceiling; overdueAmount left out`);
        return items;
      }
      const totals = openInvoiceTotals(rows, schoolId, localIsoDate(timeZone));
      return items.map((a) => ({ ...a, ...(totals.get(a.studentId) ?? { overdueAmount: 0, openInvoiceCount: 0 }) }));
    } catch (err) {
      this.logger.warn(`list: open invoices of school ${schoolId} unavailable; overdueAmount left out: ${err instanceof Error ? err.message : String(err)}`);
      return items;
    }
  }

  /** One account's `paidThrough`, behind finPageReads. Fail-soft: a failed read leaves the field out. */
  async withPaidThrough(account: BillingAccount, schoolId: string, context: RequestContext): Promise<BillingAccount> {
    try {
      if (!(await financeFlagOn('finPageReads', context.tenantId))) return account;
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const bills = await readStudentBills(this.dynamoDBClient, client, context, schoolId, account.studentId);
      const paidThrough = bills && paidThroughOf(bills, account.openingBalanceRemaining);
      return paidThrough ? { ...account, paidThrough } : account;
    } catch (err) {
      this.logger.warn(`paidThrough of account ${account.id} unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return account;
    }
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: StudentAccountListOptions = {},
  ): Promise<StudentAccountListResult> {
    const pageReads = (options.sort === 'lastName' || options.classSectionYear)
      ? await financeFlagOn('finPageReads', context.tenantId)
      : false;
    if (options.sort === 'lastName' && !pageReads) {
      throw new BadRequestException({ message: 'Invalid student-accounts query', errors: [{ path: ['sort'], message: 'Invalid sort' }] });
    }
    let result = await this.listAccounts(schoolId, context, options);
    if (options.classSectionYear && pageReads) {
      const sections = await this.identityClient.getStudentClassSections(schoolId, options.classSectionYear, context);
      if (sections) {
        result = { ...result, items: result.items.map((a) => (sections.has(a.studentId) ? { ...a, classSection: sections.get(a.studentId) } : a)) };
      }
    }
    if (options.include !== 'payerContact') return result;
    return { ...result, items: await this.withPayerContacts(result.items, context) };
  }

  private async listAccounts(
    schoolId: string,
    context: RequestContext,
    options: StudentAccountListOptions,
  ): Promise<StudentAccountListResult> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const enrolled = await this.enrolledPredicate(schoolId, context, options.enrollment);
    if (usesAccountView(options)) return this.viewAccounts(schoolId, context, client, { ...options, enrolled });
    if (options.sort) return this.rankedAccounts(schoolId, context, client, { ...options, sort: options.sort, enrolled });

    // A caller that knows the student wants THAT student's account, not a
    // page of the school. The canonical key is (schoolId, studentId), so
    // this is one GetItem — the same read `getOrCreate` does.
    //
    // Resolving it by paging the list and matching on name instead is what
    // hid the opening-balance editor for every student outside the
    // alphabetically-first page: the old page-local name filter matched only
    // the rows already fetched, so a late-alphabet student came back empty and the
    // caller concluded the account did not exist. Keyed lookup removes that
    // failure mode entirely — independent of roll size, page size,
    // alphabetical position, and how the name happens to be spelled.
    if (options.studentId) {
      const entity = await this.dynamoDBClient.getItem<BillingAccountEntity>(
        client,
        context.tenantId,
        EntityKeyBuilder.billingAccount(schoolId, options.studentId),
      );
      const items = entity && (!enrolled || enrolled(entity.studentId)) ? [billingAccountEntityToDto(entity)] : [];
      const withTotals = await this.withOpenInvoices(
        await this.enrichWithStudentDirectory(items, schoolId, context), schoolId, context, client, options.studentId,
      );
      return {
        items: await Promise.all(withTotals.map((a) => this.withPaidThrough(a, schoolId, context))),
        hasMore: false,
      };
    }

    const limit = clampLimit(options.limit ?? 50);
    const term = searchTerm(options.search);
    if (term) return this.searchAccounts(schoolId, term, context, client, { ...options, limit, enrolled });

    const page = await queryGSIMatches<BillingAccountEntity>(
      this.dynamoDBClient,
      client,
      'GSI1',
      GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      {
        skPrefix: 'BILLING_ACCOUNT',
        ...(options.hasOutstandingBalance
          ? { filterExpression: 'balance > :zero', expressionAttributeValues: { ':zero': 0 } }
          : {}),
        ...(enrolled ? { match: (row: BillingAccountEntity) => enrolled(row.studentId) } : {}),
        limit,
        cursor: options.cursor,
      },
    );
    return {
      ...page,
      items: await this.withOpenInvoices(
        await this.enrichWithStudentDirectory(page.items.map(billingAccountEntityToDto), schoolId, context), schoolId, context, client,
      ),
    };
  }

  /** Every account of the school (GSI1 by name), up to the summary ceiling; `truncated` past it. */
  private async readAllAccounts(
    schoolId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    enrolled?: (studentId: string) => boolean,
  ): Promise<{ items: BillingAccountEntity[]; truncated: boolean }> {
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const items: BillingAccountEntity[] = [];
    let exclusiveStartKey: Record<string, any> | undefined;
    for (let page = 0; page < SUMMARY_SCAN_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<BillingAccountEntity>(
        client, 'GSI1', gsi1pk, 'BILLING_ACCOUNT', 'begins_with',
        undefined, undefined, undefined, SUMMARY_SCAN_PAGE_SIZE, true, exclusiveStartKey,
      );
      for (const e of result.items) if (!enrolled || enrolled(e.studentId)) items.push(e);
      if (!result.lastEvaluatedKey) return { items, truncated: false };
      exclusiveStartKey = decodeCursor(result.lastEvaluatedKey);
    }
    return { items, truncated: true };
  }

  /** Students on an agreement active on `today`; undefined when the agreements cannot be read in full. */
  private async readAgreementStudents(
    schoolId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    today: string,
  ): Promise<Set<string> | undefined> {
    try {
      const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
      const students = new Set<string>();
      let cursor: Record<string, any> | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await this.dynamoDBClient.queryGSI<BillingAgreementEntity>(
          client, 'GSI1', gsi1pk, 'AGREEMENT#active#', 'begins_with', undefined, undefined, undefined, 500, true, cursor,
        );
        for (const a of result.items) {
          if (a.isActive === false || a.effectiveFrom > today || today > a.effectiveTo) continue;
          for (const id of a.studentIds ?? []) students.add(id);
        }
        if (!result.lastEvaluatedKey) return students;
        cursor = decodeCursor(result.lastEvaluatedKey);
      }
      return undefined;
    } catch (err) {
      this.logger.warn(`agreements unread for account figures: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * Per-account facts for `accounts`: directory names and grades, open
   * invoices aged on the school's today, and (when asked) families. Undefined
   * when the open invoices cannot be read in full.
   */
  private async accountFacts(
    accounts: BillingAccount[],
    schoolId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    withFamilies: boolean,
  ): Promise<{ facts: Map<string, AccountFacts>; today: string; timeZone: string | null; onAgreement?: Set<string> } | undefined> {
    const [enriched, rows, timeZone, families] = await Promise.all([
      this.enrichWithStudentDirectory(accounts, schoolId, context),
      readOpenInvoices(this.dynamoDBClient, client, context, schoolId),
      this.identityClient.getTenantTimezone(context).catch(() => null),
      withFamilies ? this.identityClient.listFamilies(schoolId, context) : Promise.resolve(null),
    ]);
    if (!rows) return undefined;
    const today = localIsoDate(timeZone);
    const facts = buildAccountFacts(enriched, rows, schoolId, today);
    for (const family of families ?? []) {
      for (const id of family.memberStudentIds) {
        const f = facts.get(id);
        if (f) {
          f.familyId = family.id;
          f.familyName = family.name;
        }
      }
    }
    return { facts, today, timeZone, onAgreement: await this.readAgreementStudents(schoolId, context, client, today) };
  }

  /**
   * #1495 — the accounts matching every filter, sorted, paged by an offset
   * cursor. Read from all accounts and the school's open invoices (no index
   * can sort by owed, days late or last payment). `partial` with no rows when
   * the invoices cannot be read in full or the account scan hit its ceiling.
   */
  private async viewAccounts(
    schoolId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    options: StudentAccountListOptions & { enrolled?: (studentId: string) => boolean },
  ): Promise<StudentAccountListResult> {
    const byFollowUp = options.sort === 'followUp';
    const sort: AccountViewSort = byFollowUp ? 'owed' : options.sort === 'overdueAmount' ? 'owed' : (options.sort as AccountViewSort | undefined) ?? 'name';
    const read = await this.readAllAccounts(schoolId, context, client, options.enrolled);
    const computed = await this.accountFacts(read.items.map(billingAccountEntityToDto), schoolId, context, client, true)
      .catch((err) => {
        this.logger.warn(`list view: open invoices unavailable: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });
    if (!computed || read.truncated) return { items: [], hasMore: false, sort: options.sort, partial: true };

    const term = searchTerm(options.search)?.toLowerCase();
    const query: AccountViewQuery = options;
    let list = [...computed.facts.values()].filter((f) => matchesAccountView(f, query, computed.onAgreement));
    if (options.minDaysLate) list = list.filter((f) => (f.oldestDaysLate ?? 0) >= options.minDaysLate!);
    if (term) {
      list = list.filter((f) => `${f.account.studentFullName ?? f.account.studentName} ${f.account.studentNumber ?? ''}`.toLowerCase().includes(term));
    }
    const median = medianOwed(computed.facts.values());
    const notes = await readSchoolNotes(this.dynamoDBClient, client, context.tenantId, schoolId).catch(() => undefined);
    const byStudent = new Map<string, CollectionNoteEntity[]>();
    for (const n of notes ?? []) byStudent.set(n.studentId, [...(byStudent.get(n.studentId) ?? []), n]);
    const collections = new Map<string, StudentCollection>(
      list.map((f) => [f.account.studentId, collectionOf(byStudent.get(f.account.studentId) ?? [], f.account.totalPaid ?? 0, computed.today)]),
    );
    const planRows = await readSchoolPlanRows(this.dynamoDBClient, client, context.tenantId, schoolId).catch((err: unknown) => {
      this.logger.warn(`instalment plans unread, follow-up scores leave plans out: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (planRows === undefined) this.logger.warn('instalment plans above the read ceiling, follow-up scores leave plans out');
    const planRowsByStudent = new Map<string, InstalmentPlanEntity[]>();
    for (const r of planRows ?? []) planRowsByStudent.set(r.studentId, [...(planRowsByStudent.get(r.studentId) ?? []), r]);
    const livePlans = new Map<string, InstalmentPlanView>();
    for (const f of list) {
      const rows = planRowsByStudent.get(f.account.studentId);
      const live = rows && plansOf(rows, f.account.totalPaid ?? 0, computed.today).find((p) => p.state === 'active' || p.state === 'broken' || p.state === 'completed');
      if (live) livePlans.set(f.account.studentId, live);
    }
    const followUps = new Map(list.map((f) => [f.account.studentId, followUpOf(f, computed.today, median, !!computed.onAgreement?.has(f.account.studentId), collections.get(f.account.studentId), livePlans.get(f.account.studentId), computed.timeZone)]));
    const reminders = new Map<string, NonNullable<ReturnType<typeof reminderOf>>>();
    for (const f of list) {
      const r = reminderOf(f, computed.today, collections.get(f.account.studentId), livePlans.get(f.account.studentId), computed.timeZone);
      if (r) reminders.set(f.account.studentId, r);
    }
    const lastNames = sort === 'lastName'
      ? await this.identityClient.getStudentLastNames(schoolId, context)
      : undefined;
    const sorted = sortAccountFacts(list, sort, lastNames);
    if (byFollowUp) sorted.sort((a, b) => (followUps.get(b.account.studentId)?.score ?? 0) - (followUps.get(a.account.studentId)?.score ?? 0));
    const limit = Math.min(VIEW_MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(options.limit ?? VIEW_PAGE_SIZE)) || VIEW_PAGE_SIZE));
    const offset = Math.max(0, parseInt(Buffer.from(options.cursor ?? '', 'base64url').toString(), 10) || 0);
    const page = options.unpaged ? sorted : sorted.slice(offset, offset + limit);
    const hasMore = !options.unpaged && offset + limit < sorted.length;
    const items = page.map((f) => ({
      ...f.account,
      overdueAmount: f.overdue,
      openInvoiceCount: f.openInvoices,
      overdue: f.overdue,
      followUp: followUps.get(f.account.studentId),
      ...(livePlans.has(f.account.studentId) ? { instalmentPlan: livePlans.get(f.account.studentId) } : {}),
      ...(reminders.has(f.account.studentId) ? { reminder: reminders.get(f.account.studentId) } : {}),
      ...(collections.get(f.account.studentId)?.lastNotice ? { lastNotice: collections.get(f.account.studentId)!.lastNotice } : {}),
      ...(collections.get(f.account.studentId)?.promise ? { promise: collections.get(f.account.studentId)!.promise } : {}),
      ...(f.oldestDaysLate !== undefined ? { oldestDaysLate: f.oldestDaysLate, daysLate: f.oldestDaysLate } : {}),
      ...(f.nextDueDate ? { nextDueDate: f.nextDueDate } : {}),
      ...(f.familyId ? { familyId: f.familyId, familyName: f.familyName } : {}),
    }));
    return {
      items,
      hasMore,
      ...(hasMore ? { lastEvaluatedKey: Buffer.from(String(offset + limit)).toString('base64url') } : {}),
      sort: options.sort,
    };
  }

  /**
   * #1496 — families with their members' balances, paged by family name.
   * Only families with at least one member that has an account are listed.
   */
  async familiesView(
    schoolId: string,
    context: RequestContext,
    options: { limit?: number; cursor?: string; enrollment?: EnrollmentFilter } = {},
  ): Promise<{ items: Array<{ familyId: string; name: string; owed: number; members: Array<{ studentId: string; name: string; gradeLevel?: string; owed: number }> }>; hasMore: boolean; lastEvaluatedKey?: string; partial?: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const enrolled = await this.enrolledPredicate(schoolId, context, options.enrollment);
    const [families, read] = await Promise.all([
      this.identityClient.listFamilies(schoolId, context),
      this.readAllAccounts(schoolId, context, client, enrolled),
    ]);
    if (!families || read.truncated) return { items: [], hasMore: false, partial: true };
    const accounts = await this.enrichWithStudentDirectory(read.items.map(billingAccountEntityToDto), schoolId, context);
    const byStudent = new Map(accounts.map((a) => [a.studentId, a]));
    const rows = families
      .map((family) => {
        const members = family.memberStudentIds.flatMap((id) => {
          const a = byStudent.get(id);
          return a ? [{ studentId: id, name: a.studentFullName ?? a.studentName, ...(a.gradeLevel ? { gradeLevel: a.gradeLevel } : {}), owed: Math.max(0, a.balance ?? 0) }] : [];
        });
        return { familyId: family.id, name: family.name, owed: members.reduce((sum, m) => addMoney(sum, m.owed), 0), members };
      })
      .filter((f) => f.members.length > 0)
      .sort((a, b) => a.name.localeCompare(b.name) || (a.familyId < b.familyId ? -1 : 1));
    const limit = Math.min(VIEW_MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(options.limit ?? VIEW_PAGE_SIZE)) || VIEW_PAGE_SIZE));
    const offset = Math.max(0, parseInt(Buffer.from(options.cursor ?? '', 'base64url').toString(), 10) || 0);
    const hasMore = offset + limit < rows.length;
    return {
      items: rows.slice(offset, offset + limit),
      hasMore,
      ...(hasMore ? { lastEvaluatedKey: Buffer.from(String(offset + limit)).toString('base64url') } : {}),
    };
  }

  /**
   * The school's accounts with money past due, ranked by `sort` and cut to
   * `limit`, from one read of the school's open invoices. `partial` with no
   * rows when that read fails or stops at its ceiling: a ranking over part of
   * the invoices would put the wrong students first.
   */
  private async rankedAccounts(
    schoolId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    options: { sort: StudentAccountsSort; minDaysLate?: number; limit?: number; enrolled?: (studentId: string) => boolean },
  ): Promise<StudentAccountListResult> {
    const { sort } = options;
    const requested = Math.floor(Number(options.limit ?? RANKED_DEFAULT_LIMIT)) || RANKED_DEFAULT_LIMIT;
    const limit = Math.min(RANKED_MAX_LIMIT, Math.max(1, requested));
    let totals: Map<string, OpenInvoiceTotals>;
    try {
      const [rows, timeZone] = await Promise.all([
        readOpenInvoices(this.dynamoDBClient, client, context, schoolId),
        this.identityClient.getTenantTimezone(context).catch(() => null),
      ]);
      if (!rows) {
        this.logger.warn(`list sort=${sort}: open invoices past the read ceiling; ranking left out`);
        return { items: [], hasMore: false, sort, partial: true };
      }
      totals = openInvoiceTotals(rows, schoolId, localIsoDate(timeZone));
    } catch (err) {
      this.logger.warn(`list sort=${sort}: open invoices unavailable; ranking left out: ${err instanceof Error ? err.message : String(err)}`);
      return { items: [], hasMore: false, sort, partial: true };
    }

    const minDaysLate = options.minDaysLate ?? 0;
    const ranked = [...totals]
      .filter(([studentId, t]) =>
        t.overdueAmount > 0 && (t.daysLate ?? 0) >= minDaysLate && (!options.enrolled || options.enrolled(studentId)))
      .sort(compareRanked(sort))
      .slice(0, limit);
    const rows = await this.dynamoDBClient.batchGetItems<BillingAccountEntity>(
      client,
      ranked.map(([studentId]) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.billingAccount(schoolId, studentId) })),
    );
    const byStudent = new Map(rows.map((r) => [r.studentId, r]));
    const accounts = ranked.flatMap(([studentId]) => {
      const row = byStudent.get(studentId);
      return row ? [billingAccountEntityToDto(row)] : [];
    });
    const enriched = await this.enrichWithStudentDirectory(accounts, schoolId, context);
    return {
      items: enriched.map((a) => ({ ...a, ...totals.get(a.studentId) })),
      hasMore: false,
      sort,
    };
  }

  /** `include=payerContact`: fail-soft, a failed read leaves the field out. */
  private async withPayerContacts(items: BillingAccount[], context: RequestContext): Promise<BillingAccount[]> {
    if (items.length === 0) return items;
    try {
      const contacts = await this.identityClient.directReads.payerContacts(items.map((a) => a.studentId), context);
      return items.map((a) => (contacts.has(a.studentId) ? { ...a, payerContact: contacts.get(a.studentId) ?? null } : a));
    } catch (err) {
      this.logger.warn(`list: payer contacts unavailable for ${items.length} accounts; left out: ${err instanceof Error ? err.name : 'error'}`);
      return items;
    }
  }

  private async enrolledPredicate(
    schoolId: string,
    context: RequestContext,
    enrollment: EnrollmentFilter | undefined,
  ): Promise<((studentId: string) => boolean) | undefined> {
    if (enrollment !== 'active') return undefined;
    const directory = await this.identityClient.getStudentDirectoryBySchool(schoolId, context);
    return (studentId) => isEnrolled(directory, studentId);
  }

  /**
   * Accounts of the students whose name or student number matches `term`:
   * matched on the school roster and billing-account names, then read by key
   * in name order. The cursor is the last student examined, by name and id.
   */
  private async searchAccounts(
    schoolId: string,
    term: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    options: {
      hasOutstandingBalance?: boolean;
      enrolled?: (studentId: string) => boolean;
      limit: number;
      cursor?: string;
    },
  ): Promise<{ items: BillingAccount[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean }> {
    const students = matchStudents(
      await searchableStudents(
        () => this.identityClient.getStudentDirectoryBySchool(schoolId, context),
        this.dynamoDBClient, client, context.tenantId, schoolId,
      ),
      term,
    );
    const items: BillingAccountEntity[] = [];
    let next = resumeAt(students, decodeWalk(options.cursor)).index;
    let examined = 0;
    while (items.length < options.limit && next < students.length && examined < ACCOUNT_SEARCH_MAX_EXAMINED) {
      const chunk = students.slice(next, next + ACCOUNT_SEARCH_CHUNK);
      const rows = await this.dynamoDBClient.batchGetItems<BillingAccountEntity>(
        client,
        chunk.map(s => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.billingAccount(schoolId, s.id) })),
      );
      const byStudent = new Map(rows.map(r => [r.studentId, r]));
      for (const s of chunk) {
        next += 1;
        examined += 1;
        const account = byStudent.get(s.id);
        if (
          account &&
          (!options.hasOutstandingBalance || (account.balance ?? 0) > 0) &&
          (!options.enrolled || options.enrolled(account.studentId))
        ) {
          items.push(account);
        }
        if (items.length >= options.limit) break;
      }
    }
    const hasMore = next < students.length;
    const last = students[next - 1];
    return {
      items: await this.withOpenInvoices(
        await this.enrichWithStudentDirectory(items.map(billingAccountEntityToDto), schoolId, context), schoolId, context, client,
      ),
      lastEvaluatedKey: hasMore && last ? encodeWalk({ k: last.key, id: last.id, x: true }) : undefined,
      hasMore,
      ...(hasMore && items.length < options.limit ? { partial: true } : {}),
    };
  }

  /**
   * School-wide account aggregates for the Student Accounts header.
   *
   * Exhaustive paginated walk of the school's BILLING_ACCOUNT partition on
   * GSI1. DynamoDB can't aggregate server-side, and the list endpoint is
   * cursor-paginated with no count, so the header previously counted
   * whatever rows happened to be loaded — reading "50+ students" and
   * climbing as the operator paged.
   *
   * `balance` already carries any opening balance, so students carried over
   * from paper with no invoice are included. That is deliberately NOT the
   * same figure as the finance dashboard's `outstanding`, which is derived
   * from invoices only.
   *
   * Bounded by SUMMARY_SCAN_MAX_PAGES. Hitting the ceiling sets
   * `truncated: true` rather than silently under-reporting.
   */
  async getSummary(
    schoolId: string,
    context: RequestContext,
    options: { enrollment?: EnrollmentFilter } = {},
  ): Promise<StudentAccountSummary> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const enrolled = await this.enrolledPredicate(schoolId, context, options.enrollment);

    let totalAccounts = 0;
    let accountsWithBalance = 0;
    let accountsFullyPaid = 0;
    let totalOutstanding = 0;
    let totalPaid = 0;
    let truncated = true;
    const scanned: BillingAccountEntity[] = [];
    let exclusiveStartKey: Record<string, any> | undefined;

    for (let page = 0; page < SUMMARY_SCAN_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<BillingAccountEntity>(
        client,
        'GSI1',
        gsi1pk,
        'BILLING_ACCOUNT',
        'begins_with',
        undefined,
        undefined,
        undefined,
        SUMMARY_SCAN_PAGE_SIZE,
        true,
        exclusiveStartKey,
      );

      for (const entity of result.items) {
        if (enrolled && !enrolled(entity.studentId)) continue;
        scanned.push(entity);
        totalAccounts++;
        const paid = entity.totalPaid ?? 0;
        totalPaid = addMoney(totalPaid, paid);
        const balance = entity.balance ?? 0;
        if (balance > 0) {
          accountsWithBalance++;
          totalOutstanding = addMoney(totalOutstanding, balance);
        } else if (paid > 0) {
          // "Fully paid" means settled AFTER paying something. A student
          // who was never invoiced also has balance 0, but counting them
          // as fully paid would report the whole roll as settled on day
          // one — so a zero balance with no payment is neither bucket.
          accountsFullyPaid++;
        }
      }

      if (!result.lastEvaluatedKey) {
        truncated = false;
        break;
      }
      exclusiveStartKey = decodeCursor(result.lastEvaluatedKey);
    }

    if (truncated) {
      this.logger.warn(
        `getSummary: schoolId=${schoolId} hit the ${SUMMARY_SCAN_MAX_PAGES}-page ` +
          `ceiling after ${totalAccounts} accounts — totals are partial.`,
      );
    }

    const roundMoney = (n: number) => Math.round(n * 100) / 100;

    const report = await this.accountFacts(scanned.map(billingAccountEntityToDto), schoolId, context, client, false)
      .then((computed) => (computed ? summarizeFacts(computed.facts.values(), computed.onAgreement) : undefined))
      .catch((err) => {
        this.logger.warn(`getSummary: age figures left out: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });

    return {
      ...report,
      totalAccounts,
      accountsWithBalance,
      accountsFullyPaid,
      totalOutstanding: roundMoney(totalOutstanding),
      totalPaid: roundMoney(totalPaid),
      truncated,
    };
  }

  async getByAccountId(
    schoolId: string,
    accountId: string,
    context: RequestContext,
  ): Promise<BillingAccount> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Sprint C2.T3 — fast path: direct GetItem on the mirror row, then on the
    // canonical BillingAccount. Two GetItems beats the prior GSI1 + filter
    // scan (which was O(N) per school) on every dimension that matters here.
    const lookupKey = EntityKeyBuilder.billingAccountLookup(accountId);
    const lookup = await this.dynamoDBClient.getItem<BillingAccountLookupEntity>(
      client,
      context.tenantId,
      lookupKey,
    );

    if (lookup) {
      // Cross-school protection: the controller passes the schoolId from the
      // URL path. If the resolved account is for a different school, treat as
      // not-found (avoids leaking another school's account to a user with
      // permission only on `schoolId`).
      if (lookup.schoolId !== schoolId) {
        throw new NotFoundException(`Billing account ${accountId} not found`);
      }
      const entity = await this.dynamoDBClient.getItem<BillingAccountEntity>(
        client,
        context.tenantId,
        lookup.billingAccountKey,
      );
      if (entity) {
        return billingAccountEntityToDto(entity);
      }
      // Mirror row pointed at a non-existent BillingAccount — should not
      // happen post-backfill. Fall through to the legacy GSI scan path.
      this.logger.warn(
        `Mirror row for account ${accountId} points at missing BillingAccount ${lookup.billingAccountKey} — falling back to GSI1 scan`,
      );
    }

    // Legacy path — exercised for any pre-Sprint-C2.T3 BillingAccount that
    // hasn't yet been touched by the backfill. Removed in a follow-up PR
    // once the backfill confirms 100% coverage; until then, log a warning
    // so we can spot how often it fires.
    if (!lookup) {
      this.logger.warn(
        `getByAccountId: no mirror row for account ${accountId} — backfill not yet complete; falling back to GSI1 scan`,
      );
    }
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const result = await this.dynamoDBClient.queryGSI<BillingAccountEntity>(
      client,
      'GSI1',
      gsi1pk,
      'BILLING_ACCOUNT',
      'begins_with',
      'accountId = :accountId',
      { ':accountId': accountId },
    );

    if (result.items.length === 0) {
      throw new NotFoundException(`Billing account ${accountId} not found`);
    }

    return billingAccountEntityToDto(result.items[0]);
  }

  /**
   * Read an account's ledger in date order.
   *
   * **Why GSI2 and not the main table.** The main-table sort key is
   * `LEDGER#{accountId}#{entryId}` and `entryId` is a random uuid v4
   * (`createLedgerEntryEntity`), so a `begins_with(LEDGER#{accountId})`
   * query returns rows ordered by that uuid — i.e. arbitrarily. Every row
   * carries a running `balance`, which is only meaningful read oldest →
   * newest, so the previous ordering made the column actively misleading
   * and made `limit`/`cursor` paging return an arbitrary subset rather
   * than "the oldest N".
   *
   * GSI2 is `LEDGER#{date}#{entryId}` on student scope, which is the
   * ordering the data model already intended. The partition is the
   * *student*, so entries are narrowed to this account with a filter —
   * a student only has a second account by being enrolled at a second
   * school, so the filtered-out volume is zero for virtually every read.
   *
   * `scanIndexForward: true` — oldest first, so the running balance reads
   * down the page.
   *
   * **Within a day.** GSI2 orders one day's entries by their uuid, not by when
   * they were written, so each page is put back in write order
   * (`inWriteOrder`, shared with the statement). Sorting only works on whole
   * days, so a page that stops inside a day keeps reading to that day's end
   * and may hold more than `limit` entries; the cursor then points at the
   * day's last entry. A day longer than `LEDGER_DAY_MAX_PAGES` reads, or a
   * cursor minted before this change, still splits a day across two pages.
   */
  async getLedger(
    accountId: string,
    studentId: string,
    context: RequestContext,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<{ items: StudentLedgerEntry[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const read = (startKey: Record<string, unknown> | undefined) =>
      this.dynamoDBClient.queryGSI<LedgerEntryEntity>(
        client,
        'GSI2',
        GSIKeyBuilder.studentScope(context.tenantId, studentId),
        'LEDGER#',
        'begins_with',
        'studentAccountId = :accountId',
        { ':accountId': accountId },
        undefined,
        options.limit || 50,
        true,
        startKey,
      );

    // Cursor shape changed when this read moved to GSI2: a main-table
    // LastEvaluatedKey is {tenantId, entityKey}; an index one also carries
    // {gsi2pk, gsi2sk}. Mid rolling-deploy a client can still hold the old
    // shape, and DynamoDB rejects a start key that does not match the index
    // key schema. `decodeCursor` only catches malformed base64/JSON, not a
    // well-formed wrong shape — so drop it and restart from page one.
    const first = await read(gsi2Cursor(decodeCursor(options.cursor)));
    const page = [...first.items];
    let { lastEvaluatedKey, hasMore } = first;

    let startKey = gsi2Cursor(decodeCursor(lastEvaluatedKey));
    const day = startKey ? String(startKey.gsi2sk).split('#')[1] : undefined;
    for (let reads = 0; startKey && reads < LEDGER_DAY_MAX_PAGES; reads++) {
      const next = await read(startKey);
      const dayEnds = next.items.findIndex((e) => e.date !== day);
      const sameDay = dayEnds < 0 ? next.items : next.items.slice(0, dayEnds);
      page.push(...sameDay);
      if (dayEnds >= 0) {
        lastEvaluatedKey = encodeCursor(
          sameDay.length > 0 ? indexKey(sameDay[sameDay.length - 1]) : startKey,
        );
        hasMore = true;
        startKey = undefined;
        break;
      }
      ({ lastEvaluatedKey, hasMore } = next);
      startKey = gsi2Cursor(decodeCursor(lastEvaluatedKey));
    }
    if (startKey) {
      this.logger.warn(
        `getLedger: ${day} runs past ${LEDGER_DAY_MAX_PAGES} reads (account=${accountId}); ` +
          'the day is split across pages',
      );
    }

    return {
      items: inWriteOrder(page).map(e => ({
        id: e.entryId,
        studentAccountId: e.studentAccountId,
        entryType: e.entryType,
        referenceId: e.referenceId,
        description: e.description,
        debit: e.debit,
        credit: e.credit,
        balance: e.balance,
        date: e.date,
        createdAt: e.createdAt,
      })),
      lastEvaluatedKey,
      hasMore,
    };
  }

  /**
   * Pilot Onboarding Hardening Sprint PD.1.4 — set or revise an
   * account's opening balance (carry-forward of money owed prior to
   * EdForge).
   *
   * Behavior:
   *  - First-time set (account.openingBalance == null):
   *      • write one `'opening_balance'` ledger entry (debit=amount)
   *      • atomic account Update: balance += amount, set 3 opening-
   *        balance fields, version++
   *      • `opening_balance.set` ledger audit row in the same transaction
   *  - Revision (account.openingBalance != null AND delta != 0):
   *      • write one `'adjustment'` ledger entry with
   *        debit=max(delta,0) / credit=max(-delta,0)
   *      • atomic account Update: balance += delta, update 3 opening-
   *        balance fields, version++
   *      • `opening_balance.revised` ledger audit row in the same transaction
   *        (amount = delta, before/after opening balance)
   *  - Revision with delta === 0 (operator clicked Save without
   *    changing the amount): idempotent no-op for amount. Single
   *    UpdateItem updates asOf/note only (no ledger entry, no audit,
   *    NO version bump — avoids unnecessary 409s for concurrent
   *    payments). Returns `{ ledgerEntryId: null, isRevision: true }`.
   *
   * Concurrency: last-write-wins via the optimistic version check.
   * Whichever of `setOpeningBalance` and `PaymentsService.recordManualPayment`
   * commits first wins; the LOSER receives 409 `CONCURRENT_UPDATE`
   * and the caller (UI or smoke) retries with the post-conflict
   * state. The original plan said "payment wins" but the code
   * carries no priority field nor retry loop — that's a future
   * enhancement (server-side retry-with-backoff on
   * `recordManualPayment` for `CONCURRENT_UPDATE`). For V1 the
   * 409 → UI retry pattern is acceptable since concurrent
   * setOpeningBalance + recordManualPayment is rare in the pilot
   * workflow (operator does one at a time, in sequence).
   *
   * Returns:
   *   { account: updated entity, ledgerEntryId: new ledger row id
   *     (null on no-op revision), isRevision: boolean }
   */
  async setOpeningBalance(
    schoolId: string,
    accountId: string,
    amount: number,
    asOf: string,
    note: string | undefined,
    context: RequestContext,
    options: { confirmExistingHistory?: boolean; today?: string; expectedAmount?: number | null } = {},
  ): Promise<{
    account: BillingAccountEntity;
    ledgerEntryId: string | null;
    isRevision: boolean;
  }> {
    // ─── Defensive validation (Zod validates at the controller; this is
    // the service-layer truth so internal callers that bypass the
    // controller still get the right errors) ─────────────────────────
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestException({
        code: 'OPENING_BALANCE_NEGATIVE',
        message: 'Opening balance amount must be ≥ 0. For advance payments, use the credit-note flow.',
      });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      throw new BadRequestException({
        code: 'OPENING_BALANCE_ASOF_FORMAT',
        message: `asOf must be a YYYY-MM-DD string; got "${asOf}".`,
      });
    }
    // FIN-3.16 — the school's today, not the UTC day (F-07: between 00:00
    // and 05:45 in Kathmandu the school's own today was refused as future).
    // A bulk caller reads the school's today once and passes it.
    const today = options.today ?? localIsoDate(await this.tenantTimezone(context));
    if (asOf > today) {
      throw new BadRequestException({
        code: 'OPENING_BALANCE_ASOF_FUTURE',
        message: `asOf must be on or before today (${today}); got ${asOf}.`,
      });
    }
    if (note !== undefined && note.length > 500) {
      throw new BadRequestException({
        code: 'OPENING_BALANCE_NOTE_TOO_LONG',
        message: `note must be ≤ 500 characters; got ${note.length}.`,
      });
    }

    // ─── Resolve account ──────────────────────────────────────────────
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const lookupKey = EntityKeyBuilder.billingAccountLookup(accountId);
    const lookup = await this.dynamoDBClient.getItem<BillingAccountLookupEntity>(
      client,
      context.tenantId,
      lookupKey,
    );
    if (!lookup) {
      throw new NotFoundException({
        code: 'BILLING_ACCOUNT_NOT_FOUND',
        message: `BillingAccount ${accountId} not found.`,
      });
    }

    // Phase D security fix (P1.1) — cross-school write bypass guard.
    //
    // The `ACCOUNT#<accountId>` mirror row is TENANT-scoped, not
    // school-scoped (per the C2.T3 design: it gives an O(1) lookup
    // from accountId regardless of school). Without this check, an
    // operator with `billing:manage` on school A could pass an
    // accountId from school B (same tenant) via the school-A URL
    // and silently mutate school B's opening balance. The
    // controller's @RequirePermission only authorizes against the
    // URL's `schoolId`; the actual cross-school check MUST live at
    // the service layer where the resolved account's school is known.
    //
    // 404 (NOT 403) — per the established cross-school contract
    // (CLAUDE.md): account UUIDs are not enumerable across schools
    // by design. The same shape as the read path's check at
    // line 210 above.
    if (lookup.schoolId !== schoolId) {
      throw new NotFoundException({
        code: 'BILLING_ACCOUNT_NOT_FOUND',
        message: `BillingAccount ${accountId} not found in school ${schoolId}.`,
      });
    }

    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client,
      context.tenantId,
      lookup.billingAccountKey,
    );
    if (!account) {
      // Lookup row exists but canonical row is gone — DDB consistency
      // bug or a partial-delete. Surface as 404; ops investigates.
      throw new NotFoundException({
        code: 'BILLING_ACCOUNT_CANONICAL_MISSING',
        message: `BillingAccount ${accountId} canonical row missing despite lookup hit.`,
      });
    }
    // Defense-in-depth: the lookup check (above) already enforces
    // school-scope on the mirror row's `schoolId` field. The canonical
    // row carries its own `schoolId`; in a consistent DDB they must
    // match. Re-check here so a divergent state (mirror points to one
    // school, canonical claims another — DDB consistency bug or
    // hand-mutated data) cannot bypass the guard.
    if (account.schoolId !== schoolId) {
      this.logger.warn({
        action: 'opening_balance.cross_school_canonical_mismatch',
        accountId,
        urlSchoolId: schoolId,
        canonicalSchoolId: account.schoolId,
        lookupSchoolId: lookup.schoolId,
      });
      throw new NotFoundException({
        code: 'BILLING_ACCOUNT_NOT_FOUND',
        message: `BillingAccount ${accountId} not found in school ${schoolId}.`,
      });
    }

    // A page that says which balance it showed never writes over a later one.
    const { expectedAmount } = options;
    if (expectedAmount !== undefined) {
      const current = account.openingBalance ?? null;
      const same = expectedAmount === null || current === null ? expectedAmount === current : cmpMoney(expectedAmount, current) === 0;
      if (!same) {
        throw new ConflictException({
          code: 'OPENING_BALANCE_CHANGED',
          message: 'This previous balance changed after it was read; reload and try again',
          meta: { accountId, currentAmount: current },
        });
      }
    }

    const isRevision = account.openingBalance != null;
    const tableName = this.dynamoDBClient.getTableName();
    const referenceId = `OPENING#${account.accountId}`;
    const nowIso = new Date().toISOString();

    // ─── Path 1: revision with delta === 0 → idempotent no-op for amount,
    // single UpdateItem for asOf/note only, no version bump ──────────
    if (isRevision && account.openingBalance === amount) {
      const setClauses: string[] = ['openingBalanceAsOf = :asOf', 'updatedAt = :now'];
      const removeClauses: string[] = [];
      const attrValues: Record<string, unknown> = {
        ':asOf': asOf,
        ':now': nowIso,
      };
      if (note !== undefined) {
        setClauses.push('openingBalanceNote = :note');
        attrValues[':note'] = note;
      } else if (account.openingBalanceNote !== undefined) {
        removeClauses.push('openingBalanceNote');
      }
      const expr =
        `SET ${setClauses.join(', ')}`
        + (removeClauses.length > 0 ? ` REMOVE ${removeClauses.join(', ')}` : '');

      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        account.entityKey,
        expr,
        attrValues,
      );
      if (account.openingBalanceAsOf !== asOf) {
        await this.redateLatestOpeningEntry(client, context.tenantId, account.accountId, referenceId, asOf);
      }

      return {
        account: {
          ...account,
          openingBalanceAsOf: asOf,
          openingBalanceNote: note,
          updatedAt: nowIso,
        },
        ledgerEntryId: null,
        isRevision: true,
      };
    }

    // FIN-6.2: lowering the previous balance lowers what the family owes.
    if (isRevision && cmpMoney(amount, account.openingBalance!) < 0) {
      await assertConcessionApprover(this.identityClient, schoolId, context, 'opening_balance_reduction');
    }

    // FIN-6.1 (F-04): never revise below what has already been collected
    // against the previous balance; the paid part would turn negative.
    const settled = account.openingBalanceSettled ?? 0;
    if (isRevision && cmpMoney(amount, settled) < 0) {
      throw new ConflictException({
        code: FinanceErrors.OPENING_BALANCE_BELOW_SETTLED,
        message:
          `The previous balance cannot go below ${settled}, the amount already collected against it. `
          + 'Void or refund those payments first.',
        params: { requested: amount, settled },
      });
    }

    // FIN-6.3 (D-10, F-13): once EdForge has invoiced or collected on this
    // account, the previous balance may already include some of it.
    if (await this.hasLedgerHistory(client, context.tenantId, account.accountId, referenceId)) {
      if (options.confirmExistingHistory !== true) {
        throw new ConflictException({
          code: FinanceErrors.OPENING_BALANCE_HAS_HISTORY,
          message:
            'This account already has invoices or payments in EdForge. Check that the previous balance '
            + 'does not include any of them, then confirm and add a note.',
        });
      }
      if (!note?.trim()) {
        throw new BadRequestException({
          code: FinanceErrors.OPENING_BALANCE_NOTE_REQUIRED,
          message: 'A note is required to set the previous balance on an account with EdForge history.',
        });
      }
    }

    // ─── Path 2: first-time set OR revision with non-zero delta ───────
    const oldAmount = isRevision ? account.openingBalance! : 0;
    const delta = subMoney(amount, oldAmount);

    const ledgerInput = isRevision
      ? {
          entryType: 'adjustment' as LedgerEntryType,
          referenceId,
          description: `Opening balance revision: ${oldAmount} to ${amount}${note ? ` (${note})` : ''}`,
          // FIN-6.2 (F-04): a downward revision is a negative debit, as cancel
          // is. A credit would count the reduction as money received.
          debit: delta,
          credit: 0,
          effectiveDate: asOf,
        }
      : {
          entryType: 'opening_balance' as LedgerEntryType,
          referenceId,
          description: `Opening balance — carry-forward as of ${asOf}${note ? ` (${note})` : ''}`,
          debit: amount,
          credit: 0,
          effectiveDate: asOf,
        };

    const { ledgerEntries, items } = await this.buildCompositeLedgerTransactItems(
      account,
      [ledgerInput],
      context,
    );

    // Mutate the account Update (last item) to add opening-balance field
    // SETs. Composing post-helper-return keeps the helper's contract
    // narrow (it owns balance/totalPaid/lastPaymentDate/version+1) and
    // setOpeningBalance owns the opening-balance-specific fields.
    const accountUpdateItem: any = items[items.length - 1];
    accountUpdateItem.Update.UpdateExpression +=
      ', openingBalance = :ob, openingBalanceAsOf = :obAsOf';
    accountUpdateItem.Update.ExpressionAttributeValues[':ob'] = amount;
    accountUpdateItem.Update.ExpressionAttributeValues[':obAsOf'] = asOf;
    // FIN-6.1: a payment settling the previous balance between our read and
    // this write must not leave settled above the new amount.
    accountUpdateItem.Update.ConditionExpression +=
      ' AND (attribute_not_exists(openingBalanceSettled) OR openingBalanceSettled <= :ob)';
    if (note !== undefined) {
      accountUpdateItem.Update.UpdateExpression += ', openingBalanceNote = :obNote';
      accountUpdateItem.Update.ExpressionAttributeValues[':obNote'] = note;
    } else if (isRevision && account.openingBalanceNote !== undefined) {
      // Operator cleared the note on revision — REMOVE it.
      accountUpdateItem.Update.UpdateExpression += ' REMOVE openingBalanceNote';
    }

    items.push(buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
      action: isRevision ? 'opening_balance.revised' : 'opening_balance.set',
      subjectType: 'BILLING_ACCOUNT',
      subjectId: account.accountId,
      schoolId: account.schoolId,
      studentId: account.studentId,
      reason: note,
      amount: delta,
      refs: { ledgerEntryIds: ledgerEntries.map((e) => e.entryId) },
      before: { openingBalance: isRevision ? oldAmount : null },
      after: { openingBalance: amount, asOf },
    }, context));

    try {
      await this.dynamoDBClient.transactWrite(client, items);
    } catch (error: any) {
      const errorName = error?.name ?? '';
      if (
        errorName === 'TransactionCanceledException'
        || errorName === 'ConditionalCheckFailedException'
      ) {
        throw new ConflictException({
          code: 'CONCURRENT_UPDATE',
          message:
            'Account was updated by another process. The most common cause is a payment landing concurrently. Refresh and retry.',
        });
      }
      throw error;
    }

    return {
      account: {
        ...account,
        openingBalance: amount,
        openingBalanceAsOf: asOf,
        openingBalanceNote: note,
        balance: addMoney(account.balance, delta),
        updatedAt: nowIso,
        version: account.version + 1,
      },
      ledgerEntryId: ledgerEntries[0].entryId,
      isRevision,
    };
  }

  /**
   * A date-only edit moves the statement's "as of" with it: the newest
   * previous-balance entry takes the new date. Amounts, `date` and balances
   * are untouched; older revision entries keep the date they were written with.
   */
  private async redateLatestOpeningEntry(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    accountId: string,
    referenceId: string,
    asOf: string,
  ): Promise<void> {
    let latest: LedgerEntryEntity | undefined;
    let startKey: Record<string, any> | undefined;
    do {
      const page = await this.dynamoDBClient.query<LedgerEntryEntity>(
        client,
        tenantId,
        EntityKeyBuilder.ledgerEntry(accountId, ''),
        'referenceId = :opening',
        { ':opening': referenceId },
        undefined,
        100,
        startKey,
      );
      for (const entry of page.items) {
        if (!latest || entry.createdAt > latest.createdAt) latest = entry;
      }
      startKey = page.hasMore ? decodeCursor(page.lastEvaluatedKey) : undefined;
    } while (startKey);
    if (!latest) return;
    await this.dynamoDBClient.updateItem(
      client,
      tenantId,
      latest.entityKey,
      'SET effectiveDate = :asOf',
      { ':asOf': asOf },
      'attribute_exists(entityKey)',
    );
  }

  /** Any ledger entry on the account other than the previous balance and its revisions. */
  private async hasLedgerHistory(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    accountId: string,
    openingReferenceId: string,
  ): Promise<boolean> {
    let startKey: Record<string, any> | undefined;
    do {
      const page = await this.dynamoDBClient.query<LedgerEntryEntity>(
        client,
        tenantId,
        EntityKeyBuilder.ledgerEntry(accountId, ''),
        'referenceId <> :opening',
        { ':opening': openingReferenceId },
        undefined,
        100,
        startKey,
      );
      if (page.items.length > 0) return true;
      startKey = page.hasMore ? decodeCursor(page.lastEvaluatedKey) : undefined;
    } while (startKey);
    return false;
  }

  /**
   * The school's local day for a ledger entry written now. Ledger dates feed
   * statement periods and month boundaries as plain `YYYY-MM-DD` strings, so
   * a Kathmandu payment at 00:30 must be dated that day, not the UTC day
   * before. Identity being unreachable degrades to the UTC day rather than
   * blocking the payment (`getTenantTimezone` never throws).
   *
   * Takes the write instant so `date` is always the local day of the entry's
   * `createdAt`, even for a write that straddles midnight.
   */
  private async ledgerDate(context: RequestContext, at: string): Promise<string> {
    return localIsoDate(await this.tenantTimezone(context), new Date(at));
  }

  /** Last zone snapshotted per tenant in this process: one write per change, not per entry. */
  private readonly snapshottedTimezone = new Map<string, string>();

  /**
   * The tenant's zone (null → UTC day). FIN-3.16: a resolved zone is also
   * kept on the tenant's own finance partition (`TENANT_TIMEZONE`), so jobs
   * that run without a user's token (overdue detection) date by the
   * school's day too. Best-effort: a failed snapshot never blocks a write.
   */
  /**
   * #1939 — previous dues for many students from one file. Each row is
   * checked on its own, then against its account: no account yet (the student
   * confirmed at this school by academics) is `new` and gets one, the same
   * amount is skipped as unchanged, otherwise `new` or `update`. Unless a dry
   * run, each row is written through `setOpeningBalance` with all its rules,
   * one at a time; a refusal becomes a `fix` with its code. A rerun converges.
   */
  async importOpeningBalances(schoolId: string, dto: OpeningBalanceImportDto, context: RequestContext): Promise<OpeningBalanceImportResultDto> {
    const today = localIsoDate(await this.tenantTimezone(context));
    const rows = checkBalanceRows(dto.rows, dto.asOf, today);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let written = 0;
    for (const r of rows.filter((x) => x.outcome === 'new')) {
      let account = await this.dynamoDBClient.getItem<BillingAccountEntity>(client, context.tenantId, EntityKeyBuilder.billingAccount(schoolId, r.studentId!));
      if (account) {
        r.accountId = account.accountId;
        if (account.openingBalance != null) {
          r.previousAmount = account.openingBalance;
          if (sameMoney(account.openingBalance, r.amount!)) {
            r.outcome = 'skip';
            r.reasons.push({ code: 'unchanged', field: 'amount', message: 'The account already has this previous balance' });
            continue;
          }
          r.outcome = 'update';
        }
      } else {
        const info = await this.identityClient.getStudentInfo(r.studentId!, { ...context, schoolId }, { strict: true });
        try {
          assertStudentConfirmedInSchool(info, r.studentId!, schoolId);
        } catch (err) {
          r.outcome = 'fix';
          r.reasons.push({ code: 'student_not_in_school', field: 'studentId', message: (err as Error).message });
          continue;
        }
        if (dto.dryRun) continue;
        account = await this.getOrCreate(schoolId, r.studentId!, `${info.firstName} ${info.lastName}`.trim(), context);
        r.accountId = account.accountId;
      }
      if (dto.dryRun) continue;
      try {
        await this.setOpeningBalance(schoolId, account.accountId, r.amount!, r.asOf!, r.note, context, { today });
        written++;
      } catch (err) {
        if (!(err instanceof HttpException)) throw err;
        const body = err.getResponse() as { code?: string; message?: string | string[] };
        r.outcome = 'fix';
        r.reasons.push({
          code: 'set_refused',
          field: 'amount',
          ...(typeof body === 'object' && body?.code && { errorCode: body.code }),
          message: (typeof body === 'object' && (Array.isArray(body.message) ? body.message.join('; ') : body.message)) || err.message,
        });
      }
    }
    const result = openingBalanceImportResult(rows, !!dto.dryRun, written);
    this.logger.log(`importOpeningBalances${dto.dryRun ? ' (dry run)' : ''}: schoolId=${schoolId} new=${result.counts.new} update=${result.counts.update} fix=${result.counts.fix} skip=${result.counts.skip} written=${written}`);
    return result;
  }

  async tenantTimezone(context: RequestContext): Promise<string | null> {
    const timeZone = await this.identityClient.getTenantTimezone(context);
    if (timeZone && this.snapshottedTimezone.get(context.tenantId) !== timeZone) {
      this.snapshottedTimezone.set(context.tenantId, timeZone);
      Promise.resolve()
        .then(() => this.dynamoDBClient.getClient(context.tenantId, context.jwtToken))
        .then((client) =>
          this.dynamoDBClient.putItem(client, {
            tenantId: context.tenantId,
            entityKey: EntityKeyBuilder.tenantTimezone(),
            entityType: 'TENANT_TIMEZONE',
            timeZone,
            updatedAt: new Date().toISOString(),
          }),
        )
        .catch((err: unknown) => {
          this.snapshottedTimezone.delete(context.tenantId);
          this.logger.warn(`TENANT_TIMEZONE snapshot failed for tenant ${context.tenantId}: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    return timeZone;
  }

  /**
   * Sprint C2.B.T4 — build the two TransactWriteItems ops that record a
   * ledger entry and update the account balance, WITHOUT executing them.
   *
   * Returned items can be folded into a larger transaction (e.g. the
   * payment + invoice + ledger + account write in
   * `PaymentsService.recordManualPayment` / `completePayment`) so the
   * whole sequence either commits or fails together — closing the
   * BUG-F3 silent-failure window where a payment was marked completed
   * without a ledger entry being written.
   *
   * Returns `{ ledgerEntry, items }`:
   *   - `ledgerEntry` — the newly-built `LedgerEntryEntity` (caller may
   *     want it for post-commit logging, event payloads, etc.)
   *   - `items` — array of two `Put` + `Update` ops ready for transactWrite
   *
   * Standalone callers that DON'T want to fold into a larger transaction
   * keep using `recordLedgerEntry` (below) which executes the items inline.
   */
  async buildLedgerEntryTransactItems(
    accountEntity: BillingAccountEntity,
    entryType: LedgerEntryType,
    referenceId: string,
    description: string,
    debit: number,
    credit: number,
    context: RequestContext,
  ): Promise<{
    ledgerEntry: LedgerEntryEntity;
    items: NonNullable<TransactWriteCommandInput['TransactItems']>;
  }> {
    // FIN-3.10 — in paisa: a sum of paid invoices lands on exactly 0.
    const newBalance = subMoney(addMoney(accountEntity.balance, debit), credit);
    const newTotalPaid = addMoney(accountEntity.totalPaid, credit);
    const nowIso = new Date().toISOString();
    const date = await this.ledgerDate(context, nowIso);

    const ledgerEntry = createLedgerEntryEntity(
      context.tenantId,
      {
        studentAccountId: accountEntity.accountId,
        studentId: accountEntity.studentId,
        entryType,
        referenceId,
        description,
        debit,
        credit,
        balance: newBalance,
        date,
      },
      context.userId,
      { at: nowIso },
    );

    const tableName = this.dynamoDBClient.getTableName();

    const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      {
        Put: {
          TableName: tableName,
          Item: ledgerEntry,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
      {
        Update: {
          TableName: tableName,
          Key: {
            tenantId: accountEntity.tenantId,
            entityKey: accountEntity.entityKey,
          },
          UpdateExpression: 'SET balance = :newBalance, totalPaid = :newTotalPaid, updatedAt = :now, #v = #v + :one'
            + (credit > 0 ? ', lastPaymentDate = :payDate' : ''),
          ExpressionAttributeValues: {
            ':newBalance': newBalance,
            ':newTotalPaid': newTotalPaid,
            ':now': new Date().toISOString(),
            ':one': 1,
            ':currentVersion': accountEntity.version,
            ...(credit > 0 ? { ':payDate': date } : {}),
          },
          ExpressionAttributeNames: { '#v': 'version' },
          ConditionExpression: '#v = :currentVersion',
        },
      },
    ];

    return { ledgerEntry, items };
  }

  /**
   * Pilot Onboarding Hardening Sprint PD.1.3 — composite N-ledger /
   * single-account-delta helper.
   *
   * The existing `buildLedgerEntryTransactItems` (above) builds ONE
   * ledger Put + ONE account Update. DDB rejects duplicate keys in
   * a single `TransactWriteItems` — so Sprint PD.2.3 (payment +
   * opening-balance settlement in one atomic transaction) cannot
   * fold two ledger writes against the same account UNLESS we
   * compose them into N ledger Puts + a SINGLE account Update with
   * the summed delta.
   *
   * This helper is that composition. Both Sprint PD.1.4
   * (`setOpeningBalance`) and Sprint PD.2.3 (payment allocation
   * against opening balance) consume it.
   *
   * Behavior:
   *   - Builds 1 ledger Put per `LedgerInput`
   *   - Builds 1 account Update with `balance += Σ(debit − credit)`
   *     and `totalPaid += Σ(credit)`
   *   - Sets `lastPaymentDate` if ANY input has `credit > 0`
   *   - Optimistic concurrency: account Update is conditional on
   *     `version = :currentVersion`; on conflict the entire
   *     TransactWriteItems aborts with `TransactionCanceledException`
   *   - Increments account version by 1
   *
   * Returns `{ ledgerEntries, items, summedDelta }`:
   *   - `ledgerEntries[i]` is the entity built from `inputs[i]` (same order)
   *   - `items` flattens to `[ledgerPut, ledgerPut, ..., accountUpdate]`
   *     in input order, with the account Update LAST so the read
   *     order in any transaction-result inspector is predictable
   *   - `summedDelta` is `Σ(debit − credit)` for caller observability
   *
   * The original `buildLedgerEntryTransactItems` remains for
   * single-row callers — they don't move.
   */
  async buildCompositeLedgerTransactItems(
    accountEntity: BillingAccountEntity,
    inputs: ReadonlyArray<{
      entryType: LedgerEntryType;
      referenceId: string;
      description: string;
      debit: number;
      credit: number;
      effectiveDate?: string;
      metadata?: Record<string, unknown>;
    }>,
    context: RequestContext,
  ): Promise<{
    ledgerEntries: LedgerEntryEntity[];
    items: NonNullable<TransactWriteCommandInput['TransactItems']>;
    summedDelta: number;
  }> {
    if (inputs.length === 0) {
      throw new Error(
        'buildCompositeLedgerTransactItems: inputs[] must contain at least one ledger entry',
      );
    }

    const tableName = this.dynamoDBClient.getTableName();
    const nowIso = new Date().toISOString();
    const date = await this.ledgerDate(context, nowIso);

    // Compute running balance per entry + summed delta + summed credit.
    // Each ledger row's `balance` reflects the running balance AFTER
    // its own debit/credit is applied, accumulating from the account's
    // starting balance. This mirrors the existing single-row helper
    // (whose `balance` field is `account.balance + debit − credit`).
    let runningBalance = accountEntity.balance;
    let summedDelta = 0;
    let summedCredit = 0;
    const ledgerEntries: LedgerEntryEntity[] = [];
    const ledgerPuts: NonNullable<TransactWriteCommandInput['TransactItems']> = [];

    for (let seq = 0; seq < inputs.length; seq++) {
      const input = inputs[seq];
      runningBalance = subMoney(addMoney(runningBalance, input.debit), input.credit);
      summedDelta = subMoney(addMoney(summedDelta, input.debit), input.credit);
      summedCredit = addMoney(summedCredit, input.credit);

      const ledgerEntry = createLedgerEntryEntity(
        context.tenantId,
        {
          studentAccountId: accountEntity.accountId,
          studentId: accountEntity.studentId,
          entryType: input.entryType,
          referenceId: input.referenceId,
          description: input.description,
          debit: input.debit,
          credit: input.credit,
          balance: runningBalance,
          date,
          effectiveDate: input.effectiveDate,
          metadata: input.metadata,
        },
        context.userId,
        { at: nowIso, seq },
      );
      ledgerEntries.push(ledgerEntry);
      ledgerPuts.push({
        Put: {
          TableName: tableName,
          Item: ledgerEntry,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
    }

    // FIN-3.10 — in paisa (F-05: 0.10 + 0.20 paid left a balance of 2.78e-17).
    const newBalance = addMoney(accountEntity.balance, summedDelta);
    const newTotalPaid = addMoney(accountEntity.totalPaid, summedCredit);
    const setLastPaymentDate = summedCredit > 0;

    const accountUpdate: NonNullable<TransactWriteCommandInput['TransactItems']>[number] = {
      Update: {
        TableName: tableName,
        Key: {
          tenantId: accountEntity.tenantId,
          entityKey: accountEntity.entityKey,
        },
        UpdateExpression:
          'SET balance = :newBalance, totalPaid = :newTotalPaid, updatedAt = :now, #v = #v + :one'
          + (setLastPaymentDate ? ', lastPaymentDate = :payDate' : ''),
        ExpressionAttributeValues: {
          ':newBalance': newBalance,
          ':newTotalPaid': newTotalPaid,
          ':now': nowIso,
          ':one': 1,
          ':currentVersion': accountEntity.version,
          ...(setLastPaymentDate ? { ':payDate': date } : {}),
        },
        ExpressionAttributeNames: { '#v': 'version' },
        ConditionExpression: '#v = :currentVersion',
      },
    };

    return {
      ledgerEntries,
      items: [...ledgerPuts, accountUpdate],
      summedDelta,
    };
  }

  /**
   * Standalone wrapper: record a ledger entry and update the account
   * balance atomically. Used by callers that don't need to fold the write
   * into a larger transaction (void, refund, invoice auto-issue, manual
   * invoice issue). For the payment flow that DOES need larger
   * transactionality, callers should use `buildLedgerEntryTransactItems`
   * directly — see Sprint C2.B.T4.
   */
  async recordLedgerEntry(
    accountEntity: BillingAccountEntity,
    entryType: LedgerEntryType,
    referenceId: string,
    description: string,
    debit: number,
    credit: number,
    context: RequestContext,
  ): Promise<LedgerEntryEntity> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const { ledgerEntry, items } = await this.buildLedgerEntryTransactItems(
      accountEntity,
      entryType,
      referenceId,
      description,
      debit,
      credit,
      context,
    );
    await this.dynamoDBClient.transactWrite(client, items);
    return ledgerEntry;
  }
}
