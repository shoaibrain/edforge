/**
 * #1777 — staff ID cards for a school, printed by the school administration
 * (TenantAdmin, Principal, VicePrincipal) as a PDF in the same CR80 layouts
 * as the student cards. The staff list and each photo come through
 * identity's own reads on the caller's token, so identity's staff read rules
 * decide what is printed and no new access is granted here. Nothing is
 * stored; one audit row records who printed which staff cards, written
 * before any photo is read.
 */
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { IdCardData } from '@aibrains/pdf-renderer';
import { ID_CARDS_MAX, type StaffIdCardsQueryDto } from '@aibrains/shared-types';
import { academicFlagOn, sniffContentType } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService, type StaffResponse } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { CardCheckService } from './card-check.service';
import { schoolHead } from './doc-verify-index.service';
import { IssuedDocumentsService, schoolToday } from './issued-documents.service';
import { assertReplaceChosen, yearUnread, type IdCardsPdf } from './id-cards.service';

const PRINTERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
const PHOTO_READS_AT_ONCE = 5;
const LIST_PAGES_MAX = 20;

/** `vice_principal` -> `Vice principal`; the staff member's own title wins. */
const INTERNAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function designationOf(staff: Pick<StaffResponse, 'role' | 'title'>): string | undefined {
  if (staff.title?.trim()) return staff.title.trim();
  if (!staff.role) return undefined;
  const words = staff.role.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The school's own staff number. A login created without one carries an internal id there, which is never printed. */
export function printedStaffNumber(staff: Pick<StaffResponse, 'staffUniqueId'>): string | undefined {
  const value = staff.staffUniqueId?.trim();
  return value && !INTERNAL_ID.test(value) ? value : undefined;
}

@Injectable()
export class StaffIdCardsService {
  private readonly logger = new Logger(StaffIdCardsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identity: IdentityClientService,
    private readonly documents: IssuedDocumentsService,
    private readonly checks: CardCheckService,
  ) {}

  async render(query: StaffIdCardsQueryDto, context: RequestContext, replace = false): Promise<IdCardsPdf> {
    const { schoolId } = query;
    if (!(await academicFlagOn('acadIdCards', context.tenantId))) {
      throw new ConflictException({ code: 'ID_CARDS_DISABLED', message: 'ID cards are not turned on for this tenant', meta: { flag: 'acadIdCards' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !PRINTERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'ID_CARDS_FORBIDDEN', message: 'Only the school administration prints ID cards' });
    }

    const staff = (await this.activeStaff(schoolId, query.role, context)).filter((s) => !query.staff || query.staff.includes(s.staffId));
    if (query.staff && staff.length !== query.staff.length) {
      const here = new Set(staff.map((s) => s.staffId));
      throw new NotFoundException({ code: 'STAFF_NOT_AT_SCHOOL', message: 'Some staff are not active at this school', meta: { staffIds: query.staff.filter((id) => !here.has(id)) } });
    }
    if (staff.length === 0) {
      throw new NotFoundException({ code: 'NO_STAFF_TO_PRINT', message: 'No active staff at this school match' });
    }
    if (staff.length > ID_CARDS_MAX) {
      throw new ConflictException({ code: 'ID_CARDS_TOO_MANY', message: `Print at most ${ID_CARDS_MAX} cards at a time; choose the staff or a role`, meta: { count: staff.length, max: ID_CARDS_MAX } });
    }
    staff.sort((a, b) => `${a.firstName} ${a.lastSurname}`.localeCompare(`${b.firstName} ${b.lastSurname}`));

    assertReplaceChosen(replace, query.staff);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    await this.audit.commit(client, context, [], [{
      schoolId, action: 'STAFF_ID_CARDS_PRINTED', target: { type: 'school', id: schoolId },
      after: { staffIds: staff.map((s) => s.staffId), layout: query.layout, ...(replace && { replaced: true }) },
    }]);

    const photos = await this.photos(staff, context);
    const [look, years] = await Promise.all([
      this.documents.look(schoolId, context, 'STAFF_ID_CARD'),
      query.validUntil ? [] : this.identity.getAcademicYears(schoolId, context).catch(yearUnread),
    ]);
    const validUntil = query.validUntil ?? years.find((y) => y.isCurrent)?.endDate;
    const checks = await this.checks.issue(client, staff.map((s) => ({ holderId: s.staffId, firstName: s.firstName, lastName: s.lastSurname })), {
      kind: 'staff_id_card', schoolId, scope: schoolId, schoolName: look.branding.schoolName ?? '', head: schoolHead(look.branding), issuedOn: schoolToday(look.timezone), ...(validUntil && { validUntil }), replace,
    }, context);
    const cards: IdCardData[] = staff.map((s) => {
      const check = checks.get(s.staffId);
      return {
        name: [s.firstName, s.lastSurname].map((p) => p?.trim()).filter(Boolean).join(' '),
        staffNumber: printedStaffNumber(s),
        designation: designationOf(s),
        department: s.department,
        photoSrc: photos.get(s.staffId),
        ...(check && { verifyUrl: check.verifyUrl, cardNumber: check.cardNumber }),
      };
    });
    const buffer = await pdfRenderer().renderIdCardPdf({
      data: { kind: 'staff', cards, layout: query.layout, validUntil },
      template: look.template,
      branding: look.branding,
      settings: look.settings,
    });
    this.logger.log(JSON.stringify({ event: 'pdf_generated', docType: 'STAFF_ID_CARDS', schoolId, cards: cards.length, photos: photos.size, sizeBytes: buffer.length }));
    return { buffer, fileName: 'staff_id-cards.pdf' };
  }

  /** Active staff of the school through identity's list (its own read rules apply), every page; refuses past LIST_PAGES_MAX pages rather than print a partial list. */
  async activeStaff(schoolId: string, role: string | undefined, context: RequestContext): Promise<StaffResponse[]> {
    const out: StaffResponse[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < LIST_PAGES_MAX; page++) {
      const res = await this.identity.getSchoolStaff(schoolId, context, { role, employmentStatus: 'active', limit: 100, cursor });
      out.push(...res.items.filter((s) => s.employmentStatus === 'active'));
      if (!res.hasMore || !res.lastEvaluatedKey) return out;
      cursor = res.lastEvaluatedKey;
    }
    throw new ConflictException({
      code: 'STAFF_LIST_TOO_LONG', message: `The school has more than ${LIST_PAGES_MAX * 100} staff to list; narrow the list to one role`,
      meta: { max: LIST_PAGES_MAX * 100 },
    });
  }

  /** JPEG or PNG photos only; anything else (or a refused read) prints the empty box. */
  private async photos(staff: StaffResponse[], context: RequestContext): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    const withPhoto = staff.filter((s) => s.photoVersion);
    for (let i = 0; i < withPhoto.length; i += PHOTO_READS_AT_ONCE) {
      await Promise.all(withPhoto.slice(i, i + PHOTO_READS_AT_ONCE).map(async (s) => {
        try {
          const bytes = await this.identity.getStaffPhoto(s.staffId, s.photoVersion, context);
          const type = bytes && sniffContentType(bytes.subarray(0, 16));
          if (bytes && (type === 'image/jpeg' || type === 'image/png')) out.set(s.staffId, bytes);
        } catch (error) {
          this.logger.warn(`staff id cards: photo unavailable (${error instanceof Error ? error.name : 'error'}); printing the empty box`);
        }
      }));
    }
    return out;
  }
}
