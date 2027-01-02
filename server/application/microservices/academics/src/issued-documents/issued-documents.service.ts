import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { CertificateDocumentData, DocType, GradeSheetDocumentData, GradeSheetStudent, PdfNumbering, PdfTemplateConfig, TranscriptDocumentData } from '@aibrains/pdf-renderer';
import {
  ISSUED_DOCUMENT_SERIAL_PREFIX, RESULT_DOCUMENT_TYPES, gregorianToBs,
  type IssueDocumentDto, type IssuedDocumentDownloadDto, type IssuedDocumentListDto, type IssuedDocumentResponseDto,
  type IssuedDocumentType, type ReissueDocumentDto, type RevokeDocumentDto,
} from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, documentKey, queryEveryPage, shortHolderName, statusFromScan, DocumentObjectStorage, DOWNLOAD_URL_SECONDS } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { transferCertificateClaimKey } from '../enrollment/transfer-certificate';
import { DocVerifyIndexService, schoolHead } from './doc-verify-index.service';
import { HttpClientService } from '@app/http-client';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { StudentDuesReader, transferCertificateDues, type TransferCertificateDuesNote } from '../enrollment/transfer-certificate-dues';
import { GRADE_SHEET_DOC_TYPE, ResultPapersService } from './result-papers.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Status = IssuedDocumentResponseDto['status'];

export interface IssuedDocumentEntity extends BaseEntity {
  entityType: 'ISSUED_DOCUMENT';
  issuedDocumentId: string;
  studentId: string;
  schoolId: string;
  documentType: IssuedDocumentType;
  serialNumber: string;
  issuedOn: string;
  /** What was printed, so a duplicate reprints the same paper. */
  content: IssuedPaperContent;
  duplicateOf?: string;
  duplicateNumber?: number;
  reissueReason?: string;
  /** A grade-sheet: the published result card it prints (the class batch skips a card already printed). */
  resultCardId?: string;
  /** On an original: how many duplicates exist. */
  duplicates?: number;
  status: Status;
  storageKey: string;
  sha256: string;
  revokedAt?: string;
  revokedBy?: string;
  revokeReason?: string;
  /** Which branding and template version printed this paper. */
  look?: LookStamp;
  /** SHA-256 of `content` as printed under the verify code; set when the paper carries one. */
  contentHash?: string;
  isActive: boolean;
}

/** The branding and template versions a paper was printed with. */
export interface LookStamp {
  docType: DocType;
  brandingVersionId?: string;
  templateId?: string;
  configVersion?: number;
}

/** What a paper prints: a certificate, or (#1858 B7) a grade-sheet or transcript from published results. */
export type IssuedPaperContent = CertificateDocumentData | GradeSheetDocumentData | TranscriptDocumentData;

/** The school roles that issue, reissue, revoke and read certificates. */
const ISSUERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
const LEFT: ReadonlySet<string> = new Set(['withdrawn', 'transferred', 'graduated']);

/** The school's own template for each certificate. */
export const CERTIFICATE_DOC_TYPE: Record<IssuedDocumentType, DocType> = {
  transfer_certificate: 'TRANSFER_CERTIFICATE',
  character_certificate: 'CHARACTER_CERTIFICATE',
  bonafide_certificate: 'BONAFIDE_CERTIFICATE',
  grade_sheet: 'REPORT_CARD',
  transcript: 'TRANSCRIPT',
};

/** The template a paper prints on: a grade-sheet follows its layout (SEE, NEB or the school's own). */
export function docTypeOf(content: IssuedPaperContent): DocType {
  if (content.kind === 'grade_sheet') return GRADE_SHEET_DOC_TYPE[content.format];
  return CERTIFICATE_DOC_TYPE[content.kind];
}

/** Printing when identity cannot answer: the type's defaults with dual dates and no page numbers. */
export function fallbackTemplate(docType: DocType): PdfTemplateConfig {
  return {
    ...pdfRenderer().genericTemplateDefaults(docType, 'GENERIC'),
    dateFormat: 'dual',
    numberFormat: 'auto-from-workspace',
    currencyDisplay: 'symbol',
    footer: { showPageNumbers: false },
  };
}

/** #2386 — the printed number and shortened name the public check shows for a paper. */
export function checkFields(student: Pick<Student, 'firstName' | 'lastName'> | undefined, paperNumber: string): { paperNumber: string; holderName?: string } {
  const holderName = shortHolderName(student?.firstName, student?.lastName);
  return { paperNumber, ...(holderName && { holderName }) };
}

export const issuedDocumentKey = (studentId: string, id: string) => `ISSUED_DOCUMENT#${studentId}#${id}`;
export const issuedDocumentPrefix = (studentId: string) => `ISSUED_DOCUMENT#${studentId}#`;
export const serialCounterKey = (schoolId: string, type: IssuedDocumentType, year: number) => `ISSUED_DOCUMENT_SERIAL#${schoolId}#${type}#${year}`;
export const activeTransferCertificateKey = (studentId: string) => `ISSUED_DOCUMENT_ACTIVE#${studentId}#transfer_certificate`;

/** The serial in the school's numbering for the kind, else `TC-2083-0001`. */
export function formatSerial(type: IssuedDocumentType, year: number, n: number, numbering?: PdfNumbering): string {
  return pdfRenderer().formatSerial(numbering ?? { prefix: ISSUED_DOCUMENT_SERIAL_PREFIX[type], includeYear: true, digits: 4 }, year, n);
}

/** The counter's year: one running count across years when the school's numbering leaves the year out. */
export function counterYear(issuedOn: string, template: PdfTemplateConfig): number {
  return template.numbering?.includeYear === false ? 0 : serialYear(issuedOn, template);
}

/** The serial's year: the Bikram Sambat year, unless the school prints Gregorian dates only. */
export function serialYear(issuedOn: string, template: PdfTemplateConfig): number {
  return template.dateFormat === 'gregorian' ? Number(issuedOn.slice(0, 4)) : gregorianToBs(issuedOn).year;
}

/** Today in the school's time zone, as YYYY-MM-DD. */
export function schoolToday(timezone: string | undefined, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function dto(e: IssuedDocumentEntity): IssuedDocumentResponseDto {
  return {
    issuedDocumentId: e.issuedDocumentId,
    studentId: e.studentId,
    schoolId: e.schoolId,
    documentType: e.documentType,
    serialNumber: e.serialNumber,
    issuedOn: e.issuedOn,
    ...(e.duplicateOf && { duplicateOf: e.duplicateOf }),
    ...(e.duplicateNumber !== undefined && { duplicateNumber: e.duplicateNumber }),
    ...(e.reissueReason && { reissueReason: e.reissueReason }),
    status: e.status,
    sha256: e.sha256,
    ...(e.revokedAt && { revoked: { at: e.revokedAt, by: e.revokedBy ?? '', reason: e.revokeReason ?? '' } }),
    issuedAt: e.createdAt,
    issuedBy: e.createdBy,
  };
}

const cancelledAt = (error: unknown, index: number) => {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
};

type RevokeDeps = { dynamoDb: DynamoDBClientService; audit: AcademicAuditService; verify: DocVerifyIndexService };

async function studentDocuments(dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, studentId: string): Promise<IssuedDocumentEntity[]> {
  const rows = await queryEveryPage<IssuedDocumentEntity>(async (startKey, pageSize) => {
    const r = await dynamoDb.query<IssuedDocumentEntity>(client, tenantId, issuedDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
    return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
  });
  return rows.filter((d) => d.isActive !== false);
}

/** Revokes the original and every duplicate together; a revoked TC frees the student for a new one. */
async function revokeWithCopies(
  { dynamoDb, audit, verify }: RevokeDeps,
  client: DynamoDBDocumentClient,
  context: RequestContext,
  schoolId: string,
  studentId: string,
  original: IssuedDocumentEntity,
  reason: string,
): Promise<string> {
  const copies = (await studentDocuments(dynamoDb, client, context.tenantId, studentId))
    .filter((d) => d.duplicateOf === original.issuedDocumentId && !d.revokedAt);
  if (copies.length > 20) throw new ConflictException({ code: 'TOO_MANY_DUPLICATES', message: 'Too many duplicates to revoke in one step' });
  const now = new Date().toISOString();
  const table = dynamoDb.getTableName();
  const revokeOne = (entityKey: string, version?: number): TransactItem => ({
    Update: {
      TableName: table,
      Key: { tenantId: context.tenantId, entityKey },
      UpdateExpression: 'SET revokedAt = :now, revokedBy = :by, revokeReason = :reason, updatedAt = :now, updatedBy = :by, #version = #version + :one',
      ConditionExpression: version === undefined ? 'attribute_not_exists(revokedAt)' : '#version = :v AND attribute_not_exists(revokedAt)',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':now': now, ':by': context.userId, ':reason': reason, ':one': 1, ...(version !== undefined && { ':v': version }) },
    },
  });
  const items: TransactItem[] = [
    revokeOne(original.entityKey, original.version),
    ...copies.map((c) => revokeOne(issuedDocumentKey(studentId, c.issuedDocumentId))),
    ...(original.documentType === 'transfer_certificate' ? [{
      Delete: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: activeTransferCertificateKey(studentId) },
        ConditionExpression: 'issuedDocumentId = :id',
        ExpressionAttributeValues: { ':id': original.issuedDocumentId },
      },
    } as TransactItem] : []),
  ];
  // Marked revoked before the commit, so a revoked paper never verifies as valid; a failed revoke restores it.
  const verifyIds = [original.issuedDocumentId, ...copies.map((c) => c.issuedDocumentId)];
  await verify.setStatus(verifyIds, context.tenantId, 'revoked');
  try {
    await audit.commit(client, context, items, [{
      schoolId, action: 'ISSUED_DOCUMENT_REVOKED', target: { type: 'issued_document', id: original.issuedDocumentId },
      before: { studentId, serialNumber: original.serialNumber }, after: { reason, duplicatesRevoked: copies.length },
    }]);
  } catch (error) {
    await verify.setStatus(verifyIds, context.tenantId, 'valid').catch(() => undefined);
    if ((error as { name?: string }).name === 'TransactionCanceledException') {
      throw new ConflictException({ code: 'DOCUMENT_CHANGED', message: 'The certificate changed meanwhile; read it again and retry', meta: { issuedDocumentId: original.issuedDocumentId } });
    }
    throw error;
  }
  return now;
}

/** A student admitted again to the school that gave the leaving certificate no longer holds it. */
export async function retireLeavingCertificate(
  deps: RevokeDeps,
  client: DynamoDBDocumentClient,
  context: RequestContext,
  schoolId: string,
  studentId: string,
): Promise<void> {
  if (!(await academicFlagOn('acadIssuedDocuments', context.tenantId))) return;
  const active = await deps.dynamoDb.getItem<{ issuedDocumentId: string; schoolId?: string }>(client, context.tenantId, activeTransferCertificateKey(studentId), true);
  if (!active || active.schoolId !== schoolId) return;
  const original = await deps.dynamoDb.getItem<IssuedDocumentEntity>(client, context.tenantId, issuedDocumentKey(studentId, active.issuedDocumentId), true);
  if (!original || original.revokedAt) return;
  await revokeWithCopies(deps, client, context, schoolId, studentId, original, 'The student was admitted to the school again');
}

/**
 * #1858 B3 + B5 — certificates the school issues for a student. Issuing
 * renders the PDF on the school letterhead, stores it once in the documents
 * bucket (the role has no delete; the bucket is versioned) and records the
 * row, the next serial for that kind and year, the TC number claim and the
 * audit row in one transaction, so serials have no gaps and no repeats. A
 * student holds one live TC: another needs the first revoked. A reissue
 * reprints the stored content as "DUPLICATE n" under the same serial. Reads
 * are audited per signed link. Behind `acadIssuedDocuments` (default off).
 */
@Injectable()
export class IssuedDocumentsService {
  private readonly logger = new Logger(IssuedDocumentsService.name);
  private readonly duesReader: StudentDuesReader;

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly storage: DocumentObjectStorage,
    private readonly audit: AcademicAuditService,
    private readonly identity: IdentityClientService,
    private readonly verify: DocVerifyIndexService,
    private readonly results: ResultPapersService,
    http: HttpClientService,
  ) {
    this.duesReader = new StudentDuesReader(http);
  }

  async list(schoolId: string, studentId: string, context: RequestContext): Promise<IssuedDocumentListDto> {
    const { client } = await this.allowed(schoolId, studentId, context);
    const rows = (await queryEveryPage<IssuedDocumentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<IssuedDocumentEntity>(client, context.tenantId, issuedDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })).filter((d) => d.isActive !== false && d.schoolId === schoolId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const settled: IssuedDocumentEntity[] = [];
    for (const d of rows) settled.push(d.status === 'scanning' ? await this.settle(client, d, context).catch(() => d) : d);
    return { items: settled.map(dto) };
  }

  async issue(schoolId: string, studentId: string, body: IssueDocumentDto, context: RequestContext): Promise<IssuedDocumentResponseDto> {
    const { client, role } = await this.writable(schoolId, studentId, context);
    return this.issueFor(client, role, schoolId, studentId, body, context);
  }

  /**
   * Before a leaving that asks for its certificate is recorded: the caller
   * must be able to issue it. The scope check happens here because a
   * transferred student has left the caller's scope by the time it prints.
   */
  async beforeLeaving(schoolId: string, studentId: string, leavingDate: string, issueDate: string, context: RequestContext) {
    if (!(await academicFlagOn('acadIssuedDocuments', context.tenantId))) {
      throw new BadRequestException({ code: 'TRANSFER_CERTIFICATE_NUMBER_REQUIRED', message: 'Enter the transfer certificate number' });
    }
    if (leavingDate > issueDate) {
      throw new BadRequestException({ code: 'LEAVING_DATE_AFTER_ISSUE', message: 'The leaving date cannot be after the issue date', meta: { leavingDate, issuedOn: issueDate } });
    }
    return this.allowed(schoolId, studentId, context);
  }

  async issueFor(
    client: DynamoDBDocumentClient, role: string, schoolId: string, studentId: string, body: IssueDocumentDto, context: RequestContext,
  ): Promise<IssuedDocumentResponseDto> {
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student', meta: { studentId } });
    let leaving: Enrollment | undefined;
    let recorded: string | undefined;
    let dues: TransferCertificateDuesNote | undefined;
    if (body.documentType === 'transfer_certificate') {
      const active = await this.dynamoDb.getItem<{ issuedDocumentId: string }>(client, context.tenantId, activeTransferCertificateKey(studentId), true);
      if (active) {
        throw new ConflictException({ code: 'TRANSFER_CERTIFICATE_ALREADY_ISSUED', message: 'This student already has a transfer certificate; reissue it, or revoke it first', meta: { issuedDocumentId: active.issuedDocumentId } });
      }
      leaving = await this.endedEnrollment(client, context.tenantId, schoolId, studentId);
      // A number typed in when the student left is printed once; a revoked paper's number is never used again.
      const typed = leaving.transferCertificateNumber;
      if (typed && !(await studentDocuments(this.dynamoDb, client, context.tenantId, studentId)).some((d) => d.serialNumber === typed)) recorded = typed;
      dues = await transferCertificateDues(this.duesReader, schoolId, studentId, { duesOverrideReason: body.duesOverrideReason }, role, context);
    }
    const printed = await this.printedResults(client, schoolId, studentId, body, context);
    const look = await this.look(schoolId, context, printed?.kind === 'grade_sheet' ? GRADE_SHEET_DOC_TYPE[printed.format] : CERTIFICATE_DOC_TYPE[body.documentType]);
    const today = schoolToday(look.timezone);
    const issuedOn = body.issuedOn ?? today;
    if (issuedOn > today) {
      throw new BadRequestException({ code: 'ISSUE_DATE_IN_FUTURE', message: 'The issue date cannot be later than today at the school', meta: { issuedOn, today } });
    }
    if (body.leavingDate && body.leavingDate > issuedOn) {
      throw new BadRequestException({ code: 'LEAVING_DATE_AFTER_ISSUE', message: 'The leaving date cannot be after the issue date', meta: { leavingDate: body.leavingDate, issuedOn } });
    }
    const year = counterYear(issuedOn, look.template);
    const counterKey = serialCounterKey(schoolId, body.documentType, year);
    const table = this.dynamoDb.getTableName();

    // One id for every attempt: a retry re-renders over the same object key, so a clash leaves no extra file.
    const issuedDocumentId = randomUUID();
    const verifiable = await this.verify.docVerifyOn(context.tenantId);
    const withCheck = verifiable && (await academicFlagOn('acadPaperCheckCodes', context.tenantId));
    let indexed = false;
    // A TC number typed in by hand can hold the next serial: skip past it rather than retrying the same one.
    let skip = 0;
    let taken: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const counter = await this.dynamoDb.getItem<{ last: number }>(client, context.tenantId, counterKey, true);
      const last = counter?.last ?? 0;
      const next = last + 1 + skip;
      const serialNumber = recorded ?? formatSerial(body.documentType, year, next, look.template.numbering);
      const content = this.content(student, leaving ? { ...body, lastGradeLevel: body.lastGradeLevel ?? leaving.gradeLevel } : body, serialNumber, issuedOn, printed);
      const mark = verifiable ? await this.verify.mark(issuedDocumentId, content) : undefined;
      const doc = await this.store(schoolId, studentId, body.documentType, content, look, context, { serialNumber, issuedOn, ...(body.documentType === 'grade_sheet' && body.resultCardId && { resultCardId: body.resultCardId }) }, issuedDocumentId, mark);
      if (mark) {
        // Indexed before the commit, so a paper that exists always verifies; an issue that fails removes it again.
        await this.verify.put(issuedDocumentId, context.tenantId, { schoolName: look.branding.schoolName ?? '', ...schoolHead(look.branding), documentType: body.documentType, issuedOn, contentHash: mark.contentHash, ...(withCheck && checkFields(student, serialNumber)) });
        indexed = true;
      }
      const isTc = body.documentType === 'transfer_certificate';
      const counterWrite: TransactItem | undefined = recorded ? undefined : counter
        ? { Update: { TableName: table, Key: { tenantId: context.tenantId, entityKey: counterKey }, UpdateExpression: 'SET #last = :next, updatedAt = :now', ConditionExpression: '#last = :last', ExpressionAttributeNames: { '#last': 'last' }, ExpressionAttributeValues: { ':next': next, ':last': last, ':now': doc.createdAt } } }
        : { Put: { TableName: table, Item: { tenantId: context.tenantId, entityKey: counterKey, entityType: 'ISSUED_DOCUMENT_SERIAL', schoolId, documentType: body.documentType, year, last: next, createdAt: doc.createdAt, updatedAt: doc.createdAt }, ConditionExpression: 'attribute_not_exists(entityKey)' } };
      const guard: TransactItem | undefined = isTc
        ? { Put: { TableName: table, Item: { tenantId: context.tenantId, entityKey: activeTransferCertificateKey(studentId), entityType: 'ISSUED_DOCUMENT_ACTIVE', schoolId, studentId, issuedDocumentId: doc.issuedDocumentId, createdAt: doc.createdAt }, ConditionExpression: 'attribute_not_exists(entityKey)' } }
        : undefined;
      const claim: TransactItem | undefined = isTc
        ? { Put: { TableName: table, Item: { tenantId: context.tenantId, entityKey: transferCertificateClaimKey(schoolId, serialNumber), entityType: 'TRANSFER_CERTIFICATE_NUMBER', schoolId, studentId, transferCertificateNumber: serialNumber, issueDate: issuedOn, createdAt: doc.createdAt }, ConditionExpression: 'attribute_not_exists(entityKey) OR studentId = :sid', ExpressionAttributeValues: { ':sid': studentId } } }
        : undefined;
      const onLeaving: TransactItem | undefined = leaving
        ? { Update: { TableName: table, Key: { tenantId: context.tenantId, entityKey: leaving.entityKey }, UpdateExpression: 'SET transferCertificateNumber = :n, transferCertificateIssueDate = :d, updatedAt = :now, updatedBy = :by', ConditionExpression: 'attribute_exists(entityKey)', ExpressionAttributeValues: { ':n': serialNumber, ':d': issuedOn, ':now': doc.createdAt, ':by': context.userId } } }
        : undefined;
      const items = [counterWrite, { Put: { TableName: table, Item: doc, ConditionExpression: 'attribute_not_exists(entityKey)' } }, guard, claim, onLeaving]
        .filter((item): item is TransactItem => !!item);
      const failed = (error: unknown, item: TransactItem | undefined) => !!item && cancelledAt(error, items.indexOf(item));
      try {
        await this.audit.commit(client, context, items, [{
          schoolId, action: 'ISSUED_DOCUMENT_ISSUED', target: { type: 'issued_document', id: doc.issuedDocumentId },
          after: { studentId, documentType: body.documentType, serialNumber, issuedOn, sha256: doc.sha256, ...dues },
        }]);
      } catch (error) {
        if (failed(error, counterWrite)) continue;
        if (!recorded && failed(error, claim)) { skip++; taken = serialNumber; continue; }
        if (indexed) await this.verify.discard(issuedDocumentId, context.tenantId);
        if (recorded && failed(error, claim)) throw new ConflictException({ code: 'TRANSFER_CERTIFICATE_NUMBER_TAKEN', message: 'Another student at this school holds this transfer certificate number', meta: { transferCertificateNumber: recorded } });
        if (failed(error, guard)) throw new ConflictException({ code: 'TRANSFER_CERTIFICATE_ALREADY_ISSUED', message: 'This student already has a transfer certificate; reissue it, or revoke it first' });
        throw error;
      }
      this.logger.log(`issued document: type=${body.documentType} schoolId=${schoolId} serial=${serialNumber}`);
      return dto(doc);
    }
    if (indexed) await this.verify.discard(issuedDocumentId, context.tenantId);
    if (taken) {
      throw new ConflictException({ code: 'TRANSFER_CERTIFICATE_NUMBER_TAKEN', message: 'Other students hold the next transfer certificate numbers; change the numbering prefix for this school', meta: { transferCertificateNumber: taken } });
    }
    throw new ConflictException({ code: 'SERIAL_BUSY', message: 'Another certificate was being issued at the same time; try again' });
  }

  /** The student's latest association with this school, which must have ended. */
  private async endedEnrollment(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, studentId: string): Promise<Enrollment> {
    const r = await this.dynamoDb.queryGSI<Enrollment>(client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': tenantId }, undefined, 100, false);
    const latest = r.items
      .filter((e) => e.schoolId === schoolId)
      .sort((a, b) => (b.entryDate ?? b.enrollmentDate).localeCompare(a.entryDate ?? a.enrollmentDate))[0];
    if (!latest || !LEFT.has(latest.status)) {
      throw new ConflictException({ code: 'STUDENT_NOT_LEFT', message: 'Record the student as leaving before issuing the transfer certificate', meta: { studentId } });
    }
    return latest;
  }

  async reissue(schoolId: string, studentId: string, issuedDocumentId: string, body: ReissueDocumentDto, context: RequestContext): Promise<IssuedDocumentResponseDto> {
    const { client } = await this.writable(schoolId, studentId, context);
    const loaded = await this.load(client, schoolId, studentId, issuedDocumentId, context);
    const original = loaded.duplicateOf ? await this.load(client, schoolId, studentId, loaded.duplicateOf, context) : loaded;
    if (original.revokedAt) {
      throw new ConflictException({ code: 'DOCUMENT_REVOKED', message: 'A revoked certificate cannot be reissued; issue a new one', meta: { issuedDocumentId: original.issuedDocumentId } });
    }
    const duplicateNumber = (original.duplicates ?? 0) + 1;
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    const look = await this.look(schoolId, context, docTypeOf(original.content));
    const content: IssuedPaperContent = { ...original.content, duplicateNumber };
    const duplicateId = randomUUID();
    const mark = (await this.verify.docVerifyOn(context.tenantId)) ? await this.verify.mark(duplicateId, content) : undefined;
    const withCheck = !!mark && (await academicFlagOn('acadPaperCheckCodes', context.tenantId));
    const doc = await this.store(schoolId, studentId, original.documentType, content, look, context, {
      serialNumber: original.serialNumber, issuedOn: original.issuedOn, duplicateOf: original.issuedDocumentId, duplicateNumber, reissueReason: body.reason,
    }, duplicateId, mark);
    if (mark) {
      await this.verify.put(duplicateId, context.tenantId, { schoolName: look.branding.schoolName ?? '', ...schoolHead(look.branding), documentType: original.documentType, issuedOn: original.issuedOn, duplicateNumber, contentHash: mark.contentHash, ...(withCheck && checkFields(student, original.serialNumber)) });
    }
    const table = this.dynamoDb.getTableName();
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: table, Item: doc, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: original.entityKey },
            UpdateExpression: 'SET duplicates = :n, updatedAt = :now, updatedBy = :by, #version = #version + :one',
            ConditionExpression: '#version = :v AND attribute_not_exists(revokedAt)',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':n': duplicateNumber, ':now': doc.createdAt, ':by': context.userId, ':one': 1, ':v': original.version },
          },
        },
      ], [{
        schoolId, action: 'ISSUED_DOCUMENT_REISSUED', target: { type: 'issued_document', id: original.issuedDocumentId },
        after: { studentId, duplicateId: doc.issuedDocumentId, duplicateNumber, serialNumber: original.serialNumber, reason: body.reason, sha256: doc.sha256 },
      }]);
    } catch (error) {
      if (mark) await this.verify.discard(duplicateId, context.tenantId);
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'DOCUMENT_CHANGED', message: 'The certificate changed meanwhile; read it again and retry', meta: { issuedDocumentId: original.issuedDocumentId } });
      }
      throw error;
    }
    if (mark) await this.retireEarlierCodes(schoolId, studentId, original.issuedDocumentId, duplicateId, context);
    return dto(doc);
  }

  /**
   * #2386 — once a paper is reprinted, the codes on the copies printed before
   * it read as revoked, so a lost paper stops checking as genuine. Best effort:
   * the new copy is already issued, and a failure only leaves an old code valid.
   */
  private async retireEarlierCodes(schoolId: string, studentId: string, originalId: string, newId: string, context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadPaperCheckCodes', context.tenantId))) return;
    try {
      const earlier = (await this.list(schoolId, studentId, context)).items
        .filter((d) => d.issuedDocumentId !== newId && (d.issuedDocumentId === originalId || d.duplicateOf === originalId))
        .map((d) => d.issuedDocumentId);
      await this.verify.setStatus(earlier, context.tenantId, 'revoked');
    } catch (error) {
      this.logger.warn(`issued document: earlier codes still valid after a reprint (${(error as { name?: string }).name ?? 'error'})`);
    }
  }

  /** Revokes the original and every duplicate together; a revoked TC frees the student for a new one. */
  async revoke(schoolId: string, studentId: string, issuedDocumentId: string, body: RevokeDocumentDto, context: RequestContext): Promise<IssuedDocumentResponseDto> {
    const { client } = await this.writable(schoolId, studentId, context);
    const loaded = await this.load(client, schoolId, studentId, issuedDocumentId, context);
    const original = loaded.duplicateOf ? await this.load(client, schoolId, studentId, loaded.duplicateOf, context) : loaded;
    if (original.revokedAt) return dto(original);
    const now = await revokeWithCopies(this.revokeDeps(), client, context, schoolId, studentId, original, body.reason);
    return dto({ ...original, revokedAt: now, revokedBy: context.userId, revokeReason: body.reason });
  }

  private revokeDeps(): RevokeDeps {
    return { dynamoDb: this.dynamoDb, audit: this.audit, verify: this.verify };
  }

  async download(schoolId: string, studentId: string, issuedDocumentId: string, context: RequestContext): Promise<IssuedDocumentDownloadDto> {
    const { client } = await this.allowed(schoolId, studentId, context);
    let doc = await this.load(client, schoolId, studentId, issuedDocumentId, context);
    if (doc.status === 'scanning') doc = await this.settle(client, doc, context);
    if (doc.status !== 'ready') {
      throw new ConflictException({ code: doc.status === 'scanning' ? 'DOCUMENT_SCANNING' : 'DOCUMENT_QUARANTINED', message: doc.status === 'scanning' ? 'The certificate is still being checked; try again shortly' : 'The stored certificate failed its check', meta: { issuedDocumentId } });
    }
    // The audit row is written before the link exists: no row, no link.
    await this.audit.commit(client, context, [], [{
      schoolId, action: 'ISSUED_DOCUMENT_VIEWED', target: { type: 'issued_document', id: issuedDocumentId }, after: { studentId, serialNumber: doc.serialNumber },
    }]);
    const fileName = `${doc.serialNumber}${doc.duplicateNumber ? `-duplicate-${doc.duplicateNumber}` : ''}.pdf`;
    return { downloadUrl: await this.storage.downloadUrl(context.jwtToken, doc.storageKey, fileName), expiresIn: DOWNLOAD_URL_SECONDS };
  }

  /** A grade-sheet's or transcript's results, read before the serial is taken; undefined for a certificate. */
  private async printedResults(client: DynamoDBDocumentClient, schoolId: string, studentId: string, body: IssueDocumentDto, context: RequestContext): Promise<PrintedResults | undefined> {
    if (!RESULT_DOCUMENT_TYPES.has(body.documentType)) return undefined;
    if (!(await academicFlagOn('acadResultPapers', context.tenantId))) {
      throw new ConflictException({ code: 'RESULT_PAPERS_DISABLED', message: 'Grade-sheets and transcripts are not turned on for this tenant', meta: { flag: 'acadResultPapers' } });
    }
    if (body.documentType === 'grade_sheet') {
      return { kind: 'grade_sheet', ...(await this.results.gradeSheet(client, schoolId, studentId, body.resultCardId ?? '', context)) };
    }
    return { kind: 'transcript', ...(await this.results.transcript(client, schoolId, studentId, context)) };
  }

  private content(student: Student, body: IssueDocumentDto, serialNumber: string, issuedOn: string, printed?: PrintedResults): IssuedPaperContent {
    const name = [student.firstName, student.middleName, student.lastName].filter(Boolean).join(' ');
    const who: GradeSheetStudent = {
      name,
      studentNumber: student.studentNumber,
      ...(student.emisStudentId && { emisStudentId: student.emisStudentId }),
      ...(student.dateOfBirth && { dateOfBirth: student.dateOfBirth.slice(0, 10) }),
      ...(student.fatherName && { fatherName: student.fatherName }),
      ...(student.motherName && { motherName: student.motherName }),
    };
    const words = {
      ...(body.statement && { statement: body.statement }),
      ...(body.remarks && { remarks: body.remarks }),
    };
    if (printed?.kind === 'grade_sheet') {
      return { kind: 'grade_sheet', format: printed.format, serialNumber, issuedOn, student: who, ...printed.term, ...words };
    }
    if (printed?.kind === 'transcript') {
      return { kind: 'transcript', serialNumber, issuedOn, student: who, years: printed.years, ...(printed.cumulativeGpa !== undefined && { cumulativeGpa: printed.cumulativeGpa }), ...words };
    }
    return {
      kind: body.documentType as CertificateDocumentData['kind'],
      serialNumber,
      issuedOn,
      student: {
        ...who,
        ...(student.enrollmentDate && { admissionDate: student.enrollmentDate.slice(0, 10) }),
      },
      gradeLevel: body.lastGradeLevel ?? student.currentGradeLevel,
      ...(body.leavingDate && { leavingDate: body.leavingDate }),
      ...(body.leavingReason && { leavingReason: body.leavingReason }),
      ...(body.conduct && { conduct: body.conduct }),
      ...(body.purpose && { purpose: body.purpose }),
      ...(body.statement && { statement: body.statement }),
      ...(body.remarks && { remarks: body.remarks }),
    };
  }

  /** Renders and stores the PDF; returns the row to write (not yet written). */
  private async store(
    schoolId: string, studentId: string, documentType: IssuedDocumentType, content: IssuedPaperContent, look: Look, context: RequestContext,
    fields: { serialNumber: string; issuedOn: string; duplicateOf?: string; duplicateNumber?: number; reissueReason?: string; resultCardId?: string },
    issuedDocumentId: string = randomUUID(),
    mark?: { url: string; contentHash: string },
  ): Promise<IssuedDocumentEntity> {
    const buffer = await renderPaper(mark ? { ...content, verifyUrl: mark.url } : content, look);
    const storageKey = documentKey({ tenantId: context.tenantId, schoolId, ownerType: 'issued', ownerId: studentId, documentId: issuedDocumentId, version: 1 });
    await this.storage.put(context.jwtToken, storageKey, buffer, 'application/pdf');
    const now = new Date().toISOString();
    return {
      tenantId: context.tenantId,
      entityKey: issuedDocumentKey(studentId, issuedDocumentId),
      entityType: 'ISSUED_DOCUMENT',
      issuedDocumentId, studentId, schoolId, documentType,
      ...fields,
      content,
      status: 'scanning',
      storageKey,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      look: look.stamp,
      ...(mark && { contentHash: mark.contentHash }),
      isActive: true,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
  }

  /**
   * The school's paper for one document type: its branding (letterhead,
   * Nepali text, seal, signatories, typeface) and its own template for that
   * type. Each piece falls back when identity cannot answer.
   */
  async look(schoolId: string, context: RequestContext, docType: DocType): Promise<Look> {
    const [branding, current, school, timezone] = await Promise.all([
      this.identity.getBranding(schoolId, context).catch((err: unknown) => {
        this.logger.warn(`issued document: branding unavailable (${err instanceof Error ? err.message : String(err)}); printing without it`);
        return { branding: null, urls: undefined };
      }),
      this.identity.getCurrentTemplate(schoolId, docType, context).catch((err: unknown) => {
        this.logger.warn(`issued document: ${docType} template unavailable (${err instanceof Error ? err.message : String(err)}); printing on defaults`);
        return null;
      }),
      this.identity.getSchool(schoolId, context).catch(() => null),
      this.identity.getTenantTimezone(context).catch(() => null),
    ]);
    const stored = current?.templateConfig as unknown as PdfTemplateConfig | undefined;
    const template: PdfTemplateConfig = stored
      ? { ...stored, footer: { ...stored.footer, showPageNumbers: false } }
      : fallbackTemplate(docType);
    return {
      template,
      timezone: timezone ?? undefined,
      branding: pdfRenderer().toPdfBranding(branding, school?.name),
      settings: { defaultLocale: 'en-US', defaultCurrency: '', defaultCalendarSystem: template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat' },
      stamp: {
        docType,
        ...(branding.branding?.brandingVersionId && { brandingVersionId: branding.branding.brandingVersionId }),
        ...(current?.templateId && { templateId: current.templateId }),
        ...(current?.configVersion !== undefined && { configVersion: current.configVersion }),
      },
    };
  }

  private async settle(client: DynamoDBDocumentClient, doc: IssuedDocumentEntity, context: RequestContext): Promise<IssuedDocumentEntity> {
    const stored = await this.storage.inspect(context.jwtToken, doc.storageKey);
    const status: Status = stored ? statusFromScan(stored.scan) as Status : 'scanning';
    if (status === doc.status) return doc;
    return this.dynamoDb.updateItem<IssuedDocumentEntity>(client, context.tenantId, doc.entityKey,
      'SET #status = :s, updatedAt = :now, #version = #version + :one', { ':s': status, ':now': new Date().toISOString(), ':one': 1, ':v': doc.version }, '#version = :v',
      { '#status': 'status', '#version': 'version' });
  }

  private async scopeRole(schoolId: string, studentId: string, context: RequestContext): Promise<string | undefined> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
    }
    return scope.role;
  }

  private async allowed(schoolId: string, studentId: string, context: RequestContext): Promise<{ client: DynamoDBDocumentClient; role: string }> {
    if (!(await academicFlagOn('acadIssuedDocuments', context.tenantId))) {
      throw new ConflictException({ code: 'ISSUED_DOCUMENTS_DISABLED', message: 'Issued certificates are not turned on for this tenant', meta: { flag: 'acadIssuedDocuments' } });
    }
    const role = await this.scopeRole(schoolId, studentId, context);
    if (!role || !ISSUERS.has(role)) {
      throw new ForbiddenException({ code: 'ISSUED_DOCUMENTS_FORBIDDEN', message: 'Only the school administration issues and reads certificates' });
    }
    return { client: await this.dynamoDb.getClient(context.tenantId, context.jwtToken), role };
  }

  private writable(schoolId: string, studentId: string, context: RequestContext): Promise<{ client: DynamoDBDocumentClient; role: string }> {
    return this.allowed(schoolId, studentId, context);
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, studentId: string, issuedDocumentId: string, context: RequestContext): Promise<IssuedDocumentEntity> {
    const doc = await this.dynamoDb.getItem<IssuedDocumentEntity>(client, context.tenantId, issuedDocumentKey(studentId, issuedDocumentId), true);
    if (!doc || doc.isActive === false || doc.schoolId !== schoolId) {
      throw new NotFoundException({ code: 'ISSUED_DOCUMENT_NOT_FOUND', message: 'No such certificate for this student at the school', meta: { issuedDocumentId } });
    }
    return doc;
  }
}

type PrintedResults =
  | ({ kind: 'grade_sheet' } & Awaited<ReturnType<ResultPapersService['gradeSheet']>>)
  | ({ kind: 'transcript' } & Awaited<ReturnType<ResultPapersService['transcript']>>);

function renderPaper(data: IssuedPaperContent, look: Look): Promise<Buffer> {
  const page = { template: look.template, branding: look.branding, settings: look.settings };
  if (data.kind === 'grade_sheet') return pdfRenderer().renderGradeSheetPdf({ data, ...page });
  if (data.kind === 'transcript') return pdfRenderer().renderTranscriptPdf({ data, ...page });
  return pdfRenderer().renderCertificatePdf({ data, ...page });
}

export interface Look {
  template: PdfTemplateConfig;
  timezone?: string;
  branding: Parameters<typeof import('@aibrains/pdf-renderer').renderCertificatePdf>[0]['branding'];
  settings: Parameters<typeof import('@aibrains/pdf-renderer').renderCertificatePdf>[0]['settings'];
  stamp: LookStamp;
}
