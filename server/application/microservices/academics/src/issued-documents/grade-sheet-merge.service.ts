import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { ConflictException, ForbiddenException, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { decodeKey, queryEveryPage, academicFlagOn, DocumentObjectStorage } from '@app/common-utils';

import type { ClassGradeSheetsQueryDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { IdCardsService, PRINTERS } from './id-cards.service';
import { ResultPapersService } from './result-papers.service';
import { issuedDocumentPrefix, type IssuedDocumentEntity } from './issued-documents.service';

const MAX_SHEET_BYTES = 1024 * 1024;
/** The PDF goes back base64-encoded (a third larger) and Lambda's response limit is 6 MB: 4.4 MB of PDF stays under it. */
const MAX_MERGED_BYTES = 4_400_000;
const MAX_INPUT_BYTES = 2 * MAX_MERGED_BYTES;

/**
 * #1932 C1.5 — a classroom's already-issued grade-sheets for one exam as one
 * PDF, for the window `offset .. offset+limit` of the roster. It only reads
 * what was issued (POST /sections/:id/grade-sheets issues them): the stored,
 * scanned PDFs of each student's live original sheet for the exam's published
 * card, with one ISSUED_DOCUMENT_VIEWED audit row per sheet, written before
 * the bytes leave. Students with no ready sheet are left out. Flag
 * acadResultPapers; TenantAdmin, Principal and VicePrincipal only.
 */
@Injectable()
export class GradeSheetMergeService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly cards: IdCardsService,
    private readonly results: ResultPapersService,
    private readonly storage: DocumentObjectStorage,
    private readonly audit: AcademicAuditService,
  ) {}

  async render(sectionId: string, query: ClassGradeSheetsQueryDto, context: RequestContext): Promise<{ buffer: Buffer; fileName: string }> {
    const { schoolId } = query;
    if (!(await academicFlagOn('acadResultPapers', context.tenantId))) {
      throw new ConflictException({ code: 'RESULT_PAPERS_DISABLED', message: 'Grade-sheets and transcripts are not turned on for this tenant', meta: { flag: 'acadResultPapers' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !PRINTERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'GRADE_SHEETS_FORBIDDEN', message: 'Only the school administration prints a classroom\'s grade-sheets' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section || section.isActive === false) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    }
    if (!this.dataScope.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }

    const members = (await this.cards.members(client, schoolId, sectionId, undefined, context)).slice(query.offset, query.offset + query.limit);
    const found: { doc: IssuedDocumentEntity; studentId: string }[] = [];
    for (const m of members) {
      const cardId = await this.results.cardIdForExam(client, schoolId, m.studentId, query.examId, context);
      if (!cardId) continue;
      const doc = await this.liveSheet(client, m.studentId, cardId, context);
      if (doc?.status === 'ready' && doc.storageKey) found.push({ doc, studentId: m.studentId });
    }

    const buffers: Buffer[] = [];
    const used: typeof found = [];
    let total = 0;
    for (const f of found) {
      const bytes = await this.storage.read(context.jwtToken, f.doc.storageKey, MAX_SHEET_BYTES);
      if (!bytes) continue;
      total += bytes.length;
      if (total > MAX_INPUT_BYTES) throw this.tooLarge(query.limit);
      buffers.push(Buffer.from(bytes));
      used.push(f);
    }
    if (buffers.length === 0) {
      throw new NotFoundException({ code: 'GRADE_SHEETS_NONE', message: 'No issued grade-sheet for this exam in this part of the classroom; issue them first', meta: { offset: query.offset } });
    }

    const buffer = await pdfRenderer().mergePdfBuffers(buffers, { title: 'Grade sheets' });
    if (buffer.length > MAX_MERGED_BYTES) throw this.tooLarge(query.limit);

    await this.audit.commit(client, context, [], used.map((f) => ({
      schoolId, action: 'ISSUED_DOCUMENT_VIEWED', target: { type: 'issued_document', id: f.doc.issuedDocumentId }, after: { studentId: f.studentId, serialNumber: f.doc.serialNumber },
    })));
    return { buffer, fileName: `grade-sheets-${query.offset + 1}-${query.offset + members.length}.pdf` };
  }

  private tooLarge(limit: number): PayloadTooLargeException {
    return new PayloadTooLargeException({ code: 'GRADE_SHEETS_TOO_LARGE', message: 'These sheets are too large for one file; ask for a smaller window', meta: { limit } });
  }

  private async liveSheet(client: Parameters<DynamoDBClientService['query']>[0], studentId: string, cardId: string, context: RequestContext): Promise<IssuedDocumentEntity | undefined> {
    const rows = await queryEveryPage<IssuedDocumentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<IssuedDocumentEntity>(client, context.tenantId, issuedDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return rows.find((d) => d.isActive !== false && d.documentType === 'grade_sheet' && !d.duplicateOf && !d.revokedAt && d.resultCardId === cardId);
  }
}
