import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { decodeKey, queryEveryPage, academicFlagOn } from '@app/common-utils';
import type { BulkGradeSheetsDto, BulkGradeSheetsResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { IdCardsService, PRINTERS } from './id-cards.service';
import { ResultPapersService } from './result-papers.service';
import { IssuedDocumentsService, issuedDocumentPrefix, type IssuedDocumentEntity } from './issued-documents.service';

/**
 * #1932 C1.5 — a classroom's grade-sheets for one exam, a batch at a time.
 * Each sheet is issued through the same path as a single one (serial, QR
 * verify mark, audit, the role check), so a printed sheet is a real issued
 * paper. A call issues at most `limit` new sheets (each renders and stores a
 * PDF, and one request has to finish inside the gateway's time); students who
 * already hold a live sheet for the same published card are counted, not
 * reissued, so the call can simply be repeated until `remaining` is 0. Read
 * only on results: it never changes an exam, a mark or a card.
 */
@Injectable()
export class GradeSheetBatchService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly cards: IdCardsService,
    private readonly results: ResultPapersService,
    private readonly documents: IssuedDocumentsService,
  ) {}

  async run(sectionId: string, schoolId: string, body: BulkGradeSheetsDto, context: RequestContext): Promise<BulkGradeSheetsResponseDto> {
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

    const members = await this.cards.members(client, schoolId, sectionId, undefined, context);
    const out: BulkGradeSheetsResponseDto = { issued: [], alreadyIssued: 0, skipped: [], remaining: 0 };
    for (const m of members) {
      const cardId = await this.results.cardIdForExam(client, schoolId, m.studentId, body.examId, context);
      if (!cardId) { out.skipped.push({ studentId: m.studentId, code: 'RESULT_CARD_NOT_PUBLISHED' }); continue; }
      if (await this.alreadyIssued(client, m.studentId, cardId, context)) { out.alreadyIssued++; continue; }
      if (out.issued.length >= body.limit) { out.remaining++; continue; }
      try {
        const doc = await this.documents.issue(schoolId, m.studentId, { documentType: 'grade_sheet', resultCardId: cardId }, context);
        out.issued.push({ studentId: m.studentId, issuedDocumentId: doc.issuedDocumentId, serialNumber: doc.serialNumber });
      } catch (error) {
        const code = (error as { response?: { code?: string } }).response?.code ?? 'ISSUE_FAILED';
        out.skipped.push({ studentId: m.studentId, code });
      }
    }
    return out;
  }

  private async alreadyIssued(client: Parameters<DynamoDBClientService['query']>[0], studentId: string, cardId: string, context: RequestContext): Promise<boolean> {
    const rows = await queryEveryPage<IssuedDocumentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<IssuedDocumentEntity>(client, context.tenantId, issuedDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return rows.some((d) => d.isActive !== false && d.documentType === 'grade_sheet' && !d.duplicateOf && !d.revokedAt && d.resultCardId === cardId);
  }
}
