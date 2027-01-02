/**
 * #1858 B6 (#1777) — student ID cards for a classroom, printed by the school
 * administration (TenantAdmin, Principal, VicePrincipal) as a PDF: nine to
 * an A4 sheet or one card-sized page per side. Each card carries the
 * student's photo from their documents when one is on file, name, student
 * ID, class, roll number, guardian and validity. Nothing is stored: the
 * PDF is rendered on request, and one audit row records who printed which
 * students' cards, written before any photo is read.
 */
import { schoolHead } from './doc-verify-index.service';
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { IdCardData } from '@aibrains/pdf-renderer';
import { ID_CARDS_MAX, type IdCardsQueryDto } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, queryEveryPage, sniffContentType, DocumentObjectStorage } from '@app/common-utils';
import { guardianToCall } from '../attendance/guardian-contact';
import { loadContactBlock } from '../messaging/contact-block';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { IssuedDocumentsService, schoolToday } from './issued-documents.service';
import { CardCheckService } from './card-check.service';

type DdbClient = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

export const PRINTERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
/** A larger photo prints as the empty photo box; the card shows it at about 25 x 34 mm. */
export const ID_CARD_PHOTO_MAX_BYTES = 2 * 1024 * 1024;
const PHOTO_READS_AT_ONCE = 10;

interface PhotoRow {
  documentType?: string;
  schoolId?: string;
  status?: string;
  isActive?: boolean;
  storageKey?: string;
  fileSize?: number;
  createdAt?: string;
}

export interface IdCardsPdf {
  buffer: Buffer;
  fileName: string;
}

/** The newest live photo at the school, or none. */
export function latestPhoto(rows: readonly PhotoRow[], schoolId: string): PhotoRow | undefined {
  return rows
    .filter((r) => r.documentType === 'photo' && r.schoolId === schoolId && r.isActive !== false && (r.status === 'ready' || r.status === 'scanning') && r.storageKey && (r.fileSize ?? 0) <= ID_CARD_PHOTO_MAX_BYTES)
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
}

export function studentName(s: Pick<Student, 'firstName' | 'middleName' | 'lastName'>): string {
  return [s.firstName, s.middleName, s.lastName].map((p) => p?.trim()).filter(Boolean).join(' ');
}

/** A card printed with no expiry would cancel the one already held, so a failed read prints nothing. */
export function yearUnread(): never {
  throw new ServiceUnavailableException({ code: 'CARD_EXPIRY_UNAVAILABLE', message: 'The school year could not be read, so no cards were printed. Try again.' });
}

/** Replacing cancels the card before, so the lost cards are named; never a whole class at once. */
export function assertReplaceChosen(replace: boolean | undefined, chosen: string[] | undefined): void {
  if (replace && !chosen?.length) {
    throw new BadRequestException({ code: 'REPLACE_NEEDS_CHOICE', message: 'Choose whose lost cards to replace' });
  }
}

@Injectable()
export class IdCardsService {
  private readonly logger = new Logger(IdCardsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly storage: DocumentObjectStorage,
    private readonly audit: AcademicAuditService,
    private readonly identity: IdentityClientService,
    private readonly documents: IssuedDocumentsService,
    private readonly checks: CardCheckService,
  ) {}

  async render(sectionId: string, query: IdCardsQueryDto, context: RequestContext, replace = false): Promise<IdCardsPdf> {
    const { schoolId } = query;
    if (!(await academicFlagOn('acadIdCards', context.tenantId))) {
      throw new ConflictException({ code: 'ID_CARDS_DISABLED', message: 'ID cards are not turned on for this tenant', meta: { flag: 'acadIdCards' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !PRINTERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'ID_CARDS_FORBIDDEN', message: 'Only the school administration prints ID cards' });
    }
    assertReplaceChosen(replace, query.students);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section || section.isActive === false) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    }
    if (!this.dataScope.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }

    const members = await this.members(client, schoolId, sectionId, query.students, context);

    const students = new Map((await this.dynamoDb.batchGetItems<Student>(client, members.map((m) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(m.studentId) }))))
      .map((s) => [s.studentId, s]));

    await this.audit.commit(client, context, [], [{
      schoolId, action: 'STUDENT_ID_CARDS_PRINTED', target: { type: 'section', id: sectionId },
      after: { studentIds: members.map((m) => m.studentId), layout: query.layout, ...(replace && { replaced: true }) },
    }]);

    const photos = await this.photos(client, members.map((m) => m.studentId), schoolId, context);
    const [look, years] = await Promise.all([
      this.documents.look(schoolId, context, 'STUDENT_ID_CARD'),
      query.validUntil ? [] : this.identity.getAcademicYears(schoolId, context).catch(yearUnread),
    ]);
    const className = section.sectionName?.trim() || [section.courseName, section.sectionNumber].filter(Boolean).join(' ');
    const validUntil = query.validUntil ?? years.find((y) => y.yearId === section.academicYearId)?.endDate;
    const checks = await this.checks.issue(client, members.map((m) => ({ holderId: m.studentId, firstName: students.get(m.studentId)?.firstName, lastName: students.get(m.studentId)?.lastName })), {
      kind: 'student_id_card', schoolId, schoolName: look.branding.schoolName ?? '', head: schoolHead(look.branding), issuedOn: schoolToday(look.timezone), ...(validUntil && { validUntil }), replace,
    }, context);
    const block = await loadContactBlock(this.dynamoDb, context.tenantId);
    const cards: IdCardData[] = members.map((m) => {
      const s = students.get(m.studentId);
      const check = checks.get(m.studentId);
      // Never a guardian marked no contact: the next one, or none.
      const guardian = s && guardianToCall(s, block);
      return {
        name: (s && studentName(s)) || m.studentName?.trim() || m.studentNumber || m.studentId,
        studentNumber: s?.studentNumber ?? m.studentNumber,
        className,
        rollNumber: m.rollNumber,
        guardianName: guardian ? [guardian.firstName, guardian.lastName].filter(Boolean).join(' ') : undefined,
        guardianPhone: guardian?.phone,
        photoSrc: photos.get(m.studentId),
        ...(check && { verifyUrl: check.verifyUrl, cardNumber: check.cardNumber }),
      };
    });
    const buffer = await pdfRenderer().renderIdCardPdf({
      data: { cards, layout: query.layout, validUntil },
      template: look.template,
      branding: look.branding,
      settings: look.settings,
    });
    this.logger.log(JSON.stringify({ event: 'pdf_generated', docType: 'ID_CARDS', schoolId, sectionId, cards: cards.length, photos: photos.size, checkCodes: checks.size, sizeBytes: buffer.length }));
    const slug = className.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'classroom';
    return { buffer, fileName: `${slug}_id-cards.pdf` };
  }

  /**
   * The classroom's live members by roll number, or only the chosen ones; a
   * chosen student outside the classroom, or more than ID_CARDS_MAX, is refused.
   */
  async members(client: DdbClient, schoolId: string, sectionId: string, chosen: string[] | undefined, context: RequestContext): Promise<SectionEnrollment[]> {
    const only = chosen ? new Set(chosen) : undefined;
    const members = (await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDb.queryGSI<SectionEnrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
        'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    })).filter((m) => !only || only.has(m.studentId));
    if (only && members.length !== only.size) {
      const here = new Set(members.map((m) => m.studentId));
      throw new NotFoundException({ code: 'STUDENT_NOT_IN_SECTION', message: 'Some students are not in this classroom', meta: { studentIds: [...only].filter((id) => !here.has(id)) } });
    }
    if (members.length > ID_CARDS_MAX) {
      throw new ConflictException({ code: 'ID_CARDS_TOO_MANY', message: `Print at most ${ID_CARDS_MAX} cards at a time; choose the students`, meta: { count: members.length, max: ID_CARDS_MAX } });
    }
    return members.sort((a, b) => (a.rollNumber ?? '').localeCompare(b.rollNumber ?? '', undefined, { numeric: true }) || (a.studentName ?? '').localeCompare(b.studentName ?? ''));
  }

  /** Each student's newest photo as JPEG or PNG bytes; a photo that cannot be read is left out. */
  async photos(client: DdbClient, studentIds: string[], schoolId: string, context: RequestContext): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    for (let i = 0; i < studentIds.length; i += PHOTO_READS_AT_ONCE) {
      await Promise.all(studentIds.slice(i, i + PHOTO_READS_AT_ONCE).map(async (studentId) => {
        try {
          const rows = await queryEveryPage<PhotoRow>(async (startKey, limit) => {
            const page = await this.dynamoDb.query<PhotoRow>(
              client, context.tenantId, EntityKeyBuilder.studentDocumentPrefix(studentId), 'documentType = :photo', { ':photo': 'photo' }, undefined, limit, startKey,
            );
            return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
          });
          const photo = latestPhoto(rows, schoolId);
          if (!photo?.storageKey) return;
          const bytes = await this.storage.read(context.jwtToken, photo.storageKey, ID_CARD_PHOTO_MAX_BYTES);
          if (bytes && (sniffContentType(bytes.subarray(0, 16)) === 'image/jpeg' || sniffContentType(bytes.subarray(0, 16)) === 'image/png')) {
            out.set(studentId, Buffer.from(bytes));
          }
        } catch (error) {
          this.logger.warn(`id cards: photo unavailable (${error instanceof Error ? error.name : 'error'}); printing the empty box`);
        }
      }));
    }
    return out;
  }
}
