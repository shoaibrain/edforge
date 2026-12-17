import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { DataScope } from '../common/services/data-scope.service';
import { FinanceInvoiceReader } from './finance-invoice-reader';
import {
  DEFAULT_LIBRARY_SETTINGS, LibraryKeys, addDaysIso, lateFine, normaliseBarcode, normaliseIsbn,
  type LibrarySettings,
} from './library-rules';
import type {
  AddLibraryCopyBody as AddLibraryCopyDto, CreateLibraryTitleBody as CreateLibraryTitleDto, IssueLibraryLoanBody as IssueLibraryLoanDto,
  LibrarySettingsBody as LibrarySettingsDto, SetLibraryCopyStatusBody as SetLibraryCopyStatusDto, UpdateLibraryTitleBody as UpdateLibraryTitleDto,
} from './library.dto';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

interface Stamp { createdAt: string; createdBy: string; updatedAt: string; updatedBy: string; version: number }
interface Row extends Stamp { tenantId: string; entityKey: string; entityType: string; schoolId: string }

export interface LibraryTitle extends Row {
  entityType: 'LIBRARY_TITLE';
  titleId: string;
  title: string;
  authors: string[];
  isbn?: string;
  publisher?: string;
  publishedYear?: number;
  language?: string;
  subjects: string[];
  callNumber?: string;
  copiesTotal: number;
}

export type LibraryCopyStatus = 'available' | 'on_loan' | 'lost' | 'withdrawn';
export interface LibraryCopy extends Row {
  entityType: 'LIBRARY_COPY';
  titleId: string;
  copyId: string;
  barcode: string;
  status: LibraryCopyStatus;
  loanId?: string;
  shelf?: string;
  acquiredOn?: string;
}

export interface LibraryLoan extends Row {
  entityType: 'LIBRARY_LOAN';
  loanId: string;
  titleId: string;
  copyId: string;
  barcode: string;
  title: string;
  borrowerType: 'student' | 'staff';
  borrowerId: string;
  issuedOn: string;
  dueOn: string;
  status: 'open' | 'returned' | 'lost';
  /** The fine terms in force at issue; a later settings change does not reach a loan already out. */
  terms?: Pick<LibrarySettings, 'graceDays' | 'finePerDayNpr' | 'maxFineNpr'>;
  returnedOn?: string;
  daysLate?: number;
  fineNpr?: number;
}

export interface LibraryFine extends Row {
  entityType: 'LIBRARY_FINE';
  loanId: string;
  borrowerType: 'student' | 'staff';
  borrowerId: string;
  title: string;
  dueOn: string;
  returnedOn: string;
  chargeableDays: number;
  lateFineNpr: number;
  /** Charged when the borrower lost the copy (set by the desk at the time). */
  replacementNpr: number;
  amountNpr: number;
  status: 'pending' | 'billed' | 'waived';
  /** What the office adds to the student's finance invoice (`customLineItems`). */
  invoiceLine: { feeType: 'library'; name: string; amount: number };
  invoiceId?: string;
  invoiceLineId?: string;
  waivedReason?: string;
}

/** Open-loan marker; the due-date and borrower markers carry the same fields. */
interface LoanMarker { tenantId: string; entityKey: string; entityType: 'LIBRARY_DUE' | 'LIBRARY_BORROWER'; schoolId: string; loanId: string; dueOn: string; barcode: string; title: string; borrowerType: 'student' | 'staff'; borrowerId: string; issuedOn: string }

export interface LibraryLoanSummary { loanId: string; barcode: string; title: string; borrowerType: 'student' | 'staff'; borrowerId: string; issuedOn: string; dueOn: string; daysOverdue?: number }

const PAGE = 500;

/**
 * #1936 (C5.1–C5.3) — a school's library: the catalogue, copies by barcode,
 * issue and return with due dates on the school's own calendar day, an overdue
 * list and late fines. Everything is refused until `acadLibrary` is on for
 * the tenant. A fine is a pending record here until the office bills it on
 * the student's finance invoice as a `library` line (the fine carries that
 * line ready to send) and marks it billed, or waives it; this service never
 * writes to finance.
 */
@Injectable()
export class LibraryService {
  private readonly logger = new Logger(LibraryService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
    private readonly financeInvoices: FinanceInvoiceReader,
  ) {}

  // ── settings ────────────────────────────────────────────────────────────

  async settings(schoolId: string, context: RequestContext): Promise<LibrarySettings> {
    const client = await this.open(context);
    return this.readSettings(client, schoolId, context);
  }

  async saveSettings(schoolId: string, body: LibrarySettingsDto, context: RequestContext): Promise<LibrarySettings> {
    const client = await this.open(context);
    const now = new Date().toISOString();
    const before = await this.readSettings(client, schoolId, context);
    await this.audit.commit(client, context, [{
      Put: { TableName: this.table(), Item: { tenantId: context.tenantId, entityKey: LibraryKeys.settings(schoolId), entityType: 'LIBRARY_SETTINGS', schoolId, ...body, updatedAt: now, updatedBy: context.userId } },
    }], [{ schoolId, action: 'library.settings_saved', target: { type: 'library_settings', id: schoolId }, before: { ...before }, after: { ...body } }]);
    return { ...body } as LibrarySettings;
  }

  // ── catalogue ───────────────────────────────────────────────────────────

  async listTitles(schoolId: string, q: string | undefined, context: RequestContext): Promise<{ items: LibraryTitle[] }> {
    const client = await this.open(context);
    const needle = q?.trim().toLowerCase();
    const items = (await this.every<LibraryTitle>(client, context, LibraryKeys.titlePrefix(schoolId)))
      .filter((t) => !needle || t.title.toLowerCase().includes(needle) || t.authors.some((a) => a.toLowerCase().includes(needle)) || t.isbn === needle.replace(/[\s-]/g, '').toUpperCase())
      .sort((a, b) => a.title.localeCompare(b.title));
    return { items };
  }

  async getTitle(schoolId: string, titleId: string, context: RequestContext): Promise<{ title: LibraryTitle; copies: LibraryCopy[] }> {
    const client = await this.open(context);
    const title = await this.loadTitle(client, schoolId, titleId, context);
    const copies = (await this.every<LibraryCopy>(client, context, LibraryKeys.copyPrefix(schoolId, titleId))).sort((a, b) => a.barcode.localeCompare(b.barcode));
    return { title, copies };
  }

  async createTitle(body: CreateLibraryTitleDto, context: RequestContext): Promise<LibraryTitle> {
    const client = await this.open(context);
    const { schoolId, isbn: rawIsbn, ...fields } = body;
    const isbn = this.isbnOf(rawIsbn);
    const titleId = randomUUID();
    const row: LibraryTitle = {
      tenantId: context.tenantId, entityKey: LibraryKeys.title(schoolId, titleId), entityType: 'LIBRARY_TITLE', schoolId, titleId,
      ...(fields as Omit<LibraryTitle, keyof Row | 'titleId' | 'copiesTotal'>), ...(isbn !== undefined && { isbn }), copiesTotal: 0, ...this.stamp(context),
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }],
      [{ schoolId, action: 'library.title_created', target: { type: 'library_title', id: titleId }, after: { title: row.title, isbn: row.isbn } }]);
    return row;
  }

  async updateTitle(schoolId: string, titleId: string, body: UpdateLibraryTitleDto, context: RequestContext): Promise<LibraryTitle> {
    const client = await this.open(context);
    const current = await this.loadTitle(client, schoolId, titleId, context);
    const { version, ...changes } = body;
    const next: LibraryTitle = { ...current, ...changes, updatedAt: new Date().toISOString(), updatedBy: context.userId, version: version + 1 };
    if (changes.isbn !== undefined) {
      const isbn = this.isbnOf(changes.isbn);
      changes.isbn = isbn ?? '';
      if (isbn) next.isbn = isbn;
      else delete next.isbn;
    }
    try {
      await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: next, ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': version } } }],
        [{ schoolId, action: 'library.title_updated', target: { type: 'library_title', id: titleId }, before: pick(current, Object.keys(changes)), after: { ...changes } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'LIBRARY_TITLE_CHANGED', message: 'The title changed meanwhile; read it again and retry', meta: { titleId } });
      throw error;
    }
    return next;
  }

  // ── copies ──────────────────────────────────────────────────────────────

  async addCopy(titleId: string, body: AddLibraryCopyDto, context: RequestContext): Promise<LibraryCopy> {
    const client = await this.open(context);
    const { schoolId } = body;
    const title = await this.loadTitle(client, schoolId, titleId, context);
    const barcode = this.barcodeOf(body.barcode);
    const copyId = randomUUID();
    const copy: LibraryCopy = {
      tenantId: context.tenantId, entityKey: LibraryKeys.copy(schoolId, titleId, copyId), entityType: 'LIBRARY_COPY', schoolId, titleId, copyId, barcode,
      status: 'available', ...(body.shelf && { shelf: body.shelf }), ...(body.acquiredOn && { acquiredOn: body.acquiredOn }), ...this.stamp(context),
    };
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.table(), Item: { tenantId: context.tenantId, entityKey: LibraryKeys.barcode(schoolId, barcode), entityType: 'LIBRARY_BARCODE', schoolId, titleId, copyId }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Put: { TableName: this.table(), Item: copy, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Update: { TableName: this.table(), Key: this.key(context, title.entityKey), UpdateExpression: 'ADD copiesTotal :one', ConditionExpression: 'attribute_exists(entityKey)', ExpressionAttributeValues: { ':one': 1 } } },
      ], [{ schoolId, action: 'library.copy_added', target: { type: 'library_copy', id: copyId }, after: { titleId, barcode } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'LIBRARY_BARCODE_TAKEN', message: 'Another copy at this school has this barcode', meta: { barcode } });
      throw error;
    }
    return copy;
  }

  async lookupBarcode(schoolId: string, rawBarcode: string, context: RequestContext): Promise<{ title: LibraryTitle; copy: LibraryCopy; loan?: LibraryLoan }> {
    const client = await this.open(context);
    const copy = await this.copyByBarcode(client, schoolId, this.barcodeOf(rawBarcode), context);
    const title = await this.loadTitle(client, schoolId, copy.titleId, context);
    const loan = copy.loanId ? await this.dynamoDb.getItem<LibraryLoan>(client, context.tenantId, LibraryKeys.loan(schoolId, copy.loanId)) : null;
    return { title, copy, ...(loan && { loan }) };
  }

  /** Lost or withdrawn takes a copy off the shelf; available puts it back. A copy on loan is returned first. */
  async setCopyStatus(titleId: string, copyId: string, body: SetLibraryCopyStatusDto, context: RequestContext): Promise<LibraryCopy> {
    const client = await this.open(context);
    const { schoolId } = body;
    const copy = await this.dynamoDb.getItem<LibraryCopy>(client, context.tenantId, LibraryKeys.copy(schoolId, titleId, copyId), true);
    if (!copy) throw new NotFoundException({ code: 'LIBRARY_COPY_NOT_FOUND', message: 'No such copy at this school', meta: { copyId } });
    if (copy.status === 'on_loan') throw new ConflictException({ code: 'LIBRARY_COPY_ON_LOAN', message: 'This copy is on loan; return it first', meta: { copyId, loanId: copy.loanId } });
    if (copy.status === body.status) return copy;
    const next: LibraryCopy = { ...copy, status: body.status, updatedAt: new Date().toISOString(), updatedBy: context.userId, version: copy.version + 1 };
    try {
      await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: next, ConditionExpression: '#v = :v AND #s <> :onLoan', ExpressionAttributeNames: { '#v': 'version', '#s': 'status' }, ExpressionAttributeValues: { ':v': copy.version, ':onLoan': 'on_loan' } } }],
        [{ schoolId, action: 'library.copy_status_changed', target: { type: 'library_copy', id: copyId }, before: { status: copy.status }, after: { status: body.status }, reason: body.reason }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'LIBRARY_COPY_CHANGED', message: 'The copy changed meanwhile; read it again and retry', meta: { copyId } });
      throw error;
    }
    return next;
  }

  // ── circulation ─────────────────────────────────────────────────────────

  async issue(body: IssueLibraryLoanDto, context: RequestContext): Promise<LibraryLoan> {
    const client = await this.open(context);
    const { schoolId, borrowerType, borrowerId } = body;
    const barcode = this.barcodeOf(body.barcode);
    if (borrowerType === 'student') await this.studentInScope(schoolId, borrowerId, context);
    else if (!(await this.identityClient.getStaffIfExists(borrowerId, context))) {
      throw new NotFoundException({ code: 'LIBRARY_BORROWER_NOT_FOUND', message: 'No staff member has this id', meta: { borrowerId } });
    }
    const [copy, settings, today] = await Promise.all([
      this.copyByBarcode(client, schoolId, barcode, context),
      this.readSettings(client, schoolId, context),
      this.today(context),
    ]);
    if (copy.status !== 'available') {
      throw new ConflictException({ code: 'LIBRARY_COPY_NOT_AVAILABLE', message: copy.status === 'on_loan' ? 'This copy is already on loan' : `This copy is ${copy.status}`, meta: { barcode, status: copy.status } });
    }
    const dueOn = body.dueOn ?? addDaysIso(today, settings.loanDays);
    if (dueOn < today) throw new BadRequestException({ code: 'LIBRARY_DUE_IN_PAST', message: 'The due date cannot be before today', meta: { dueOn, today } });
    const title = await this.loadTitle(client, schoolId, copy.titleId, context);
    const loanId = randomUUID();
    const loan: LibraryLoan = {
      tenantId: context.tenantId, entityKey: LibraryKeys.loan(schoolId, loanId), entityType: 'LIBRARY_LOAN', schoolId, loanId,
      titleId: copy.titleId, copyId: copy.copyId, barcode, title: title.title, borrowerType, borrowerId, issuedOn: today, dueOn, status: 'open',
      terms: { graceDays: settings.graceDays, finePerDayNpr: settings.finePerDayNpr, maxFineNpr: settings.maxFineNpr }, ...this.stamp(context),
    };
    const marker = { tenantId: context.tenantId, schoolId, loanId, dueOn, barcode, title: title.title, borrowerType, borrowerId, issuedOn: today };
    try {
      await this.audit.commit(client, context, [
        { Update: {
          TableName: this.table(), Key: this.key(context, copy.entityKey),
          UpdateExpression: 'SET #s = :onLoan, loanId = :loanId, updatedAt = :now, updatedBy = :by ADD #v :one',
          ConditionExpression: '#s = :available AND #v = :v',
          ExpressionAttributeNames: { '#s': 'status', '#v': 'version' },
          ExpressionAttributeValues: { ':onLoan': 'on_loan', ':available': 'available', ':loanId': loanId, ':now': loan.createdAt, ':by': context.userId, ':one': 1, ':v': copy.version },
        } },
        { Update: {
          TableName: this.table(), Key: this.key(context, LibraryKeys.holds(schoolId, borrowerId)),
          UpdateExpression: 'SET entityType = :type, schoolId = :school ADD openLoans :one',
          ConditionExpression: 'attribute_not_exists(openLoans) OR openLoans < :max',
          ExpressionAttributeValues: { ':type': 'LIBRARY_HOLDS', ':school': schoolId, ':one': 1, ':max': settings.maxOpenLoans },
        } },
        { Put: { TableName: this.table(), Item: loan, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Put: { TableName: this.table(), Item: { ...marker, entityKey: LibraryKeys.due(schoolId, dueOn, loanId), entityType: 'LIBRARY_DUE' } } },
        { Put: { TableName: this.table(), Item: { ...marker, entityKey: LibraryKeys.borrower(schoolId, borrowerId, loanId), entityType: 'LIBRARY_BORROWER' } } },
      ], [{ schoolId, action: 'library.loan_issued', target: { type: 'library_loan', id: loanId }, after: { barcode, borrowerType, borrowerId, dueOn } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'LIBRARY_COPY_NOT_AVAILABLE', message: 'This copy was issued or changed meanwhile', meta: { barcode } });
      if (failedAt(error, 1)) throw new ConflictException({ code: 'LIBRARY_LOAN_LIMIT', message: `This borrower already has ${settings.maxOpenLoans} books out`, meta: { borrowerId, maxOpenLoans: settings.maxOpenLoans } });
      throw error;
    }
    this.logger.log(`library loan issued: schoolId=${schoolId} loanId=${loanId} dueOn=${dueOn}`);
    return loan;
  }

  /**
   * Closes the loan on the copy behind a scanned barcode. A late return records
   * the fine, with the terms in force when the loan was issued, in the same
   * write. `lost` closes the loan without the book: the copy becomes lost and
   * the fine adds the replacement charge the desk states.
   */
  async returnCopy(schoolId: string, rawBarcode: string, context: RequestContext, lost?: { replacementNpr: number }): Promise<{ loan: LibraryLoan; fine?: LibraryFine }> {
    const client = await this.open(context);
    const barcode = this.barcodeOf(rawBarcode);
    const [copy, settings, today] = await Promise.all([
      this.copyByBarcode(client, schoolId, barcode, context),
      this.readSettings(client, schoolId, context),
      this.today(context),
    ]);
    if (copy.status !== 'on_loan' || !copy.loanId) throw new ConflictException({ code: 'LIBRARY_COPY_NOT_ON_LOAN', message: 'This copy is not on loan', meta: { barcode, status: copy.status } });
    const loan = await this.dynamoDb.getItem<LibraryLoan>(client, context.tenantId, LibraryKeys.loan(schoolId, copy.loanId), true);
    if (!loan || loan.status !== 'open') throw new ConflictException({ code: 'LIBRARY_LOAN_NOT_OPEN', message: 'The loan on this copy is not open', meta: { barcode, loanId: copy.loanId } });
    const counter = await this.dynamoDb.getItem<{ openLoans?: number }>(client, context.tenantId, LibraryKeys.holds(schoolId, loan.borrowerId), true);
    const assessed = lateFine(loan.dueOn, today, loan.terms ?? settings);
    const replacementNpr = lost?.replacementNpr ?? 0;
    const amountNpr = assessed.amountNpr + replacementNpr;
    const now = new Date().toISOString();
    const closed: LibraryLoan = {
      ...loan, status: lost ? 'lost' : 'returned', returnedOn: today, daysLate: assessed.daysLate, fineNpr: amountNpr,
      updatedAt: now, updatedBy: context.userId, version: loan.version + 1,
    };
    const fine: LibraryFine | undefined = amountNpr > 0 ? {
      tenantId: context.tenantId, entityKey: LibraryKeys.fine(schoolId, loan.loanId), entityType: 'LIBRARY_FINE', schoolId, loanId: loan.loanId,
      borrowerType: loan.borrowerType, borrowerId: loan.borrowerId, title: loan.title, dueOn: loan.dueOn, returnedOn: today,
      chargeableDays: assessed.chargeableDays, lateFineNpr: assessed.amountNpr, replacementNpr, amountNpr, status: 'pending',
      invoiceLine: { feeType: 'library', name: `${lost ? 'Library book lost' : 'Library fine'}: ${loan.title}`.slice(0, 120), amount: amountNpr },
      ...this.stamp(context),
    } : undefined;
    // The counter only goes down when it is above 0, so a missing or zeroed counter (inconsistent data) never blocks a return.
    const decrement = (counter?.openLoans ?? 0) > 0;
    try {
      await this.audit.commit(client, context, [
        { Update: {
          TableName: this.table(), Key: this.key(context, copy.entityKey),
          UpdateExpression: 'SET #s = :next, updatedAt = :now, updatedBy = :by REMOVE loanId ADD #v :one',
          ConditionExpression: '#s = :onLoan AND loanId = :loanId',
          ExpressionAttributeNames: { '#s': 'status', '#v': 'version' },
          ExpressionAttributeValues: { ':next': lost ? 'lost' : 'available', ':onLoan': 'on_loan', ':loanId': loan.loanId, ':now': now, ':by': context.userId, ':one': 1 },
        } },
        { Put: { TableName: this.table(), Item: closed, ConditionExpression: '#s = :open', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':open': 'open' } } },
        { Delete: { TableName: this.table(), Key: this.key(context, LibraryKeys.due(schoolId, loan.dueOn, loan.loanId)) } },
        { Delete: { TableName: this.table(), Key: this.key(context, LibraryKeys.borrower(schoolId, loan.borrowerId, loan.loanId)) } },
        ...(fine ? [{ Put: { TableName: this.table(), Item: fine, ConditionExpression: 'attribute_not_exists(entityKey)' } }] : []),
        ...(decrement ? [{ Update: { TableName: this.table(), Key: this.key(context, LibraryKeys.holds(schoolId, loan.borrowerId)), UpdateExpression: 'ADD openLoans :minus', ConditionExpression: 'openLoans > :zero', ExpressionAttributeValues: { ':minus': -1, ':zero': 0 } } }] : []),
      ], [{
        schoolId, action: lost ? 'library.loan_lost' : 'library.loan_returned', target: { type: 'library_loan', id: loan.loanId },
        after: { barcode, returnedOn: today, daysLate: assessed.daysLate, lateFineNpr: assessed.amountNpr, replacementNpr, fineNpr: amountNpr },
      }]);
    } catch (error) {
      if (failedAt(error, 0) || failedAt(error, 1)) throw new ConflictException({ code: 'LIBRARY_LOAN_NOT_OPEN', message: 'This copy was returned meanwhile', meta: { barcode } });
      if (failedAt(error, fine ? 5 : 4)) throw new ConflictException({ code: 'LIBRARY_LOAN_CHANGED', message: 'The borrower\'s loans changed meanwhile; scan the copy again', meta: { barcode } });
      throw error;
    }
    return { loan: closed, ...(fine && { fine }) };
  }

  /** Open loans whose due date is before the school's today, oldest first. */
  async overdue(schoolId: string, context: RequestContext): Promise<{ today: string; items: LibraryLoanSummary[] }> {
    const client = await this.open(context);
    const today = await this.today(context);
    const [markers, visible] = await Promise.all([
      this.every<LoanMarker>(client, context, LibraryKeys.duePrefix(schoolId), 'dueOn < :today', { ':today': today }),
      this.visibleBorrowers(schoolId, context),
    ]);
    return { today, items: markers.filter(visible).map((m) => ({ ...summary(m), daysOverdue: lateFine(m.dueOn, today, { graceDays: 0, finePerDayNpr: 0, maxFineNpr: 0 }).daysLate })) };
  }

  async borrowerLoans(schoolId: string, borrowerId: string, context: RequestContext): Promise<{ items: LibraryLoanSummary[] }> {
    const client = await this.open(context);
    const [markers, visible] = await Promise.all([
      this.every<LoanMarker>(client, context, LibraryKeys.borrowerPrefix(schoolId, borrowerId)),
      this.visibleBorrowers(schoolId, context),
    ]);
    return { items: markers.filter(visible).map(summary).sort((a, b) => a.dueOn.localeCompare(b.dueOn)) };
  }

  // ── fines ───────────────────────────────────────────────────────────────

  async fines(schoolId: string, status: LibraryFine['status'] | undefined, context: RequestContext): Promise<{ items: LibraryFine[] }> {
    const client = await this.open(context);
    const [items, visible] = await Promise.all([
      this.every<LibraryFine>(client, context, LibraryKeys.finePrefix(schoolId), status && '#s = :s', status && { ':s': status }, status && { '#s': 'status' }),
      this.visibleBorrowers(schoolId, context),
    ]);
    return { items: items.filter(visible).sort((a, b) => b.returnedOn.localeCompare(a.returnedOn)) };
  }

  async waiveFine(schoolId: string, loanId: string, reason: string, context: RequestContext): Promise<LibraryFine> {
    const client = await this.open(context);
    const fine = await this.pendingFine(client, schoolId, loanId, context);
    return this.settle(client, schoolId, fine, context, 'waived', { waivedReason: reason }, 'library.fine_waived', reason);
  }

  /**
   * Marks a student's fine billed against the finance invoice that carries it:
   * finance must show the invoice (read with the caller's own token), for this
   * student, not cancelled or written off, with a `library` line for exactly
   * the fine's amount. Each invoice line settles one fine (a claim row in the
   * same write), so one line cannot be counted for two fines.
   */
  async billFine(schoolId: string, loanId: string, invoiceId: string, context: RequestContext): Promise<LibraryFine> {
    const client = await this.open(context);
    const fine = await this.pendingFine(client, schoolId, loanId, context);
    if (fine.borrowerType !== 'student') {
      throw new ConflictException({ code: 'LIBRARY_FINE_NOT_INVOICEABLE', message: 'A staff fine is not billed on a student invoice; waive it once it is settled', meta: { loanId } });
    }
    const invoice = await this.financeInvoices.invoice(schoolId, invoiceId, context);
    if (!invoice || invoice.studentId !== fine.borrowerId) {
      throw new NotFoundException({ code: 'LIBRARY_INVOICE_NOT_FOUND', message: 'Finance has no such invoice for this student at the school', meta: { invoiceId } });
    }
    if (invoice.status === 'cancelled' || invoice.status === 'written_off') {
      throw new ConflictException({ code: 'LIBRARY_INVOICE_CLOSED', message: `The invoice is ${invoice.status}`, meta: { invoiceId, status: invoice.status } });
    }
    const line = (invoice.lineItems ?? []).find((l) => l.feeType === 'library' && Math.round(l.total * 100) === fine.amountNpr * 100);
    if (!line) {
      throw new ConflictException({ code: 'LIBRARY_INVOICE_LINE_MISSING', message: `The invoice has no library line for NPR ${fine.amountNpr}`, meta: { invoiceId, amountNpr: fine.amountNpr } });
    }
    return this.settle(client, schoolId, fine, context, 'billed', { invoiceId, invoiceLineId: line.id }, 'library.fine_billed', undefined, [{
      Put: {
        TableName: this.table(), ConditionExpression: 'attribute_not_exists(entityKey)',
        Item: { tenantId: context.tenantId, entityKey: LibraryKeys.invoiceLine(schoolId, invoiceId, line.id), entityType: 'LIBRARY_INVOICE_LINE', schoolId, loanId, invoiceId, ...this.stamp(context) },
      },
    }]);
  }

  private async pendingFine(client: DynamoDBDocumentClient, schoolId: string, loanId: string, context: RequestContext): Promise<LibraryFine> {
    const fine = await this.dynamoDb.getItem<LibraryFine>(client, context.tenantId, LibraryKeys.fine(schoolId, loanId), true);
    if (!fine) throw new NotFoundException({ code: 'LIBRARY_FINE_NOT_FOUND', message: 'No fine for this loan', meta: { loanId } });
    if (fine.status !== 'pending') throw new ConflictException({ code: 'LIBRARY_FINE_SETTLED', message: `This fine is already ${fine.status}`, meta: { loanId, status: fine.status } });
    return fine;
  }

  private async settle(client: DynamoDBDocumentClient, schoolId: string, fine: LibraryFine, context: RequestContext, status: 'billed' | 'waived', fields: Partial<LibraryFine>, action: string, reason?: string, extra: TransactItem[] = []): Promise<LibraryFine> {
    const { loanId } = fine;
    const next: LibraryFine = { ...fine, ...fields, status, updatedAt: new Date().toISOString(), updatedBy: context.userId, version: fine.version + 1 };
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.table(), Item: next, ConditionExpression: '#s = :pending', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':pending': 'pending' } } },
        ...extra,
      ], [{ schoolId, action, target: { type: 'library_fine', id: loanId }, before: { status: 'pending', amountNpr: fine.amountNpr }, after: { status, ...fields }, ...(reason && { reason }) }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'LIBRARY_FINE_SETTLED', message: 'This fine was settled meanwhile', meta: { loanId } });
      if (failedAt(error, 1)) throw new ConflictException({ code: 'LIBRARY_INVOICE_LINE_USED', message: 'That invoice line already settles another fine', meta: { loanId, invoiceId: fields.invoiceId } });
      throw error;
    }
    return next;
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private async open(context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadLibrary', context.tenantId))) {
      throw new ConflictException({ code: 'LIBRARY_DISABLED', message: 'The library is not turned on for this tenant', meta: { flag: 'acadLibrary' } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async readSettings(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<LibrarySettings> {
    const row = await this.dynamoDb.getItem<Partial<LibrarySettings>>(client, context.tenantId, LibraryKeys.settings(schoolId));
    return {
      loanDays: row?.loanDays ?? DEFAULT_LIBRARY_SETTINGS.loanDays,
      graceDays: row?.graceDays ?? DEFAULT_LIBRARY_SETTINGS.graceDays,
      finePerDayNpr: row?.finePerDayNpr ?? DEFAULT_LIBRARY_SETTINGS.finePerDayNpr,
      maxOpenLoans: row?.maxOpenLoans ?? DEFAULT_LIBRARY_SETTINGS.maxOpenLoans,
      maxFineNpr: row?.maxFineNpr ?? DEFAULT_LIBRARY_SETTINGS.maxFineNpr,
    };
  }

  private async loadTitle(client: DynamoDBDocumentClient, schoolId: string, titleId: string, context: RequestContext): Promise<LibraryTitle> {
    const title = await this.dynamoDb.getItem<LibraryTitle>(client, context.tenantId, LibraryKeys.title(schoolId, titleId), true);
    if (!title) throw new NotFoundException({ code: 'LIBRARY_TITLE_NOT_FOUND', message: 'No such title in this school\'s catalogue', meta: { titleId } });
    return title;
  }

  private async copyByBarcode(client: DynamoDBDocumentClient, schoolId: string, barcode: string, context: RequestContext): Promise<LibraryCopy> {
    const lock = await this.dynamoDb.getItem<{ titleId: string; copyId: string }>(client, context.tenantId, LibraryKeys.barcode(schoolId, barcode), true);
    const copy = lock && await this.dynamoDb.getItem<LibraryCopy>(client, context.tenantId, LibraryKeys.copy(schoolId, lock.titleId, lock.copyId), true);
    if (!copy) throw new NotFoundException({ code: 'LIBRARY_BARCODE_NOT_FOUND', message: 'No copy at this school has this barcode', meta: { barcode } });
    return copy;
  }

  private async studentInScope(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
    }
  }

  /**
   * The school's own day. Due dates and fines must not quietly shift by the
   * UTC offset, so a missing time zone (identity unreachable) refuses the call.
   */
  private async today(context: RequestContext): Promise<string> {
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    if (!timeZone) throw new ServiceUnavailableException({ code: 'LIBRARY_TIMEZONE_UNAVAILABLE', message: 'The school\'s time zone could not be read; try again', meta: {} });
    return localIsoDate(timeZone);
  }

  /**
   * Which loans and fines the caller may list: everything with a school-wide
   * scope; otherwise only their own students' (a teacher's sections), and no
   * staff borrowers.
   */
  private async visibleBorrowers(schoolId: string, context: RequestContext): Promise<(row: { borrowerType: string; borrowerId: string }) => boolean> {
    const scope: DataScope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'school') return () => true;
    const students = new Set(scope.studentIds ?? []);
    return (row) => row.borrowerType === 'student' && students.has(row.borrowerId);
  }

  private async every<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string, filter?: string, values?: Record<string, unknown>, names?: Record<string, string>): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, filter, values, names, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, PAGE);
  }

  private barcodeOf(raw: string): string {
    try {
      return normaliseBarcode(raw);
    } catch (error) {
      throw new BadRequestException({ code: 'LIBRARY_BARCODE_INVALID', message: (error as Error).message, meta: { barcode: raw } });
    }
  }

  private isbnOf(raw: string | undefined): string | undefined {
    if (raw === undefined || raw.trim() === '') return undefined;
    const isbn = normaliseIsbn(raw);
    if (!isbn) throw new BadRequestException({ code: 'LIBRARY_ISBN_INVALID', message: 'This is not a valid ISBN-10 or ISBN-13', meta: { isbn: raw } });
    return isbn;
  }

  private stamp(context: RequestContext): Stamp {
    const now = new Date().toISOString();
    return { createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1 };
  }

  private key(context: RequestContext, entityKey: string) {
    return { tenantId: context.tenantId, entityKey };
  }

  private table(): string {
    return this.dynamoDb.getTableName();
  }
}

function summary(m: LoanMarker): LibraryLoanSummary {
  return { loanId: m.loanId, barcode: m.barcode, title: m.title, borrowerType: m.borrowerType, borrowerId: m.borrowerId, issuedOn: m.issuedOn, dueOn: m.dueOn };
}

function pick(row: object, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((k) => [k, (row as Record<string, unknown>)[k]]));
}

/** True when the transaction was cancelled by the condition on item `index`. */
export function failedAt(error: unknown, index: number): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
}
