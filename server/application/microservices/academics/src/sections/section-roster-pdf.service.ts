/**
 * ACAD-3.B05 (#1246.5) — a classroom's class list as a PDF on the school
 * letterhead, rendered with `@aibrains/pdf-renderer`'s `<ClassListPdf>` from
 * the same branding and header settings finance prints invoices with. The
 * printed date follows that template's date format: B.S., or B.S. with A.D.
 * beneath in dual mode.
 */
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ClassListRow, ClassListTemplateConfig, PdfTemplateConfig } from '@aibrains/pdf-renderer';
import type { SectionRosterPdfQueryDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { CourseSection } from '../common/entities/course.entity';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { SectionEnrollmentService } from './section-enrollment.service';
import { schoolDay } from '../common/services/school-day';

/** Used when the school's invoice template cannot be read: A4, every header line, B.S. with A.D. */
const FALLBACK_TEMPLATE: PdfTemplateConfig = {
  pageSize: 'A4',
  orientation: 'portrait',
  margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: true, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: true },
  dateFormat: 'dual',
  numberFormat: 'auto-from-workspace',
  currencyDisplay: 'symbol',
  labelLanguages: ['en'],
};

export interface RosterPdf {
  buffer: Buffer;
  fileName: string;
}

export function orderRows(rows: ClassListRow[], order: SectionRosterPdfQueryDto['order']): ClassListRow[] {
  const byName = (a: ClassListRow, b: ClassListRow) => a.name.localeCompare(b.name);
  const numeric = (a = '', b = '') => a.localeCompare(b, undefined, { numeric: true });
  if (order === 'studentId') return [...rows].sort((a, b) => numeric(a.studentNumber, b.studentNumber) || byName(a, b));
  if (order === 'grade') return [...rows].sort((a, b) => numeric(a.grade, b.grade) || byName(a, b));
  return [...rows].sort(byName);
}

@Injectable()
export class SectionRosterPdfService {
  private readonly logger = new Logger(SectionRosterPdfService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly enrollment: SectionEnrollmentService,
  ) {}

  async render(sectionId: string, query: SectionRosterPdfQueryDto, context: RequestContext): Promise<RosterPdf> {
    const { schoolId } = query;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section || !section.courseId || section.isActive === false) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }

    const only = query.students ? new Set(query.students) : undefined;
    const members = (await this.enrollment.activeMembers(client, context, schoolId, sectionId))
      .filter((m) => !only || only.has(m.studentId));
    const rows = orderRows(members.map((m) => ({
      name: m.studentName?.trim() || m.studentNumber || m.studentId,
      studentNumber: m.studentNumber,
      grade: m.currentGradeLevel,
    })), query.order);

    const [branding, template, school, years] = await Promise.all([
      this.identityClient.getBranding(schoolId, context).catch((err: unknown) => {
        this.logger.warn(`roster pdf: branding unavailable (${err instanceof Error ? err.message : String(err)}); printing without it`);
        return { branding: null, urls: undefined };
      }),
      this.identityClient.getCurrentTemplate(schoolId, 'INVOICE', context)
        .then((r) => r.templateConfig as unknown as PdfTemplateConfig)
        .catch(() => FALLBACK_TEMPLATE),
      this.identityClient.getSchool(schoolId, context).catch(() => null),
      this.identityClient.getAcademicYears(schoolId, context).catch(() => []),
    ]);
    const include = new Set(query.include ?? []);
    const classListTemplate: ClassListTemplateConfig = {
      ...template,
      columns: { studentId: include.has('studentId'), grade: include.has('grade') },
    };
    const classroomName = section.sectionName?.trim() || [section.courseName, section.sectionNumber].filter(Boolean).join(' ');
    const printedOn = query.printedOn ?? (await schoolDay(this.identityClient, context));
    const buffer = await pdfRenderer().renderClassListPdf({
      data: {
        classroomName,
        courseName: section.sectionName ? section.courseName : undefined,
        academicYear: years.find((y) => y.yearId === section.academicYearId)?.name,
        teacherName: section.primaryTeacherName,
        printedOn,
        rows,
      },
      template: classListTemplate,
      branding: {
        schoolName: branding.branding?.formalName || school?.name,
        addressLines: branding.branding?.addressLines,
        phone: branding.branding?.phone,
        email: branding.branding?.email,
        tagline: branding.branding?.tagline,
        primaryColor: branding.branding?.colorPalette?.primary,
        accentColor: branding.branding?.colorPalette?.accent,
        logoSrc: branding.urls?.logo,
      },
      settings: {
        defaultLocale: 'en-US',
        defaultCurrency: '',
        defaultCalendarSystem: classListTemplate.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat',
      },
    });
    this.logger.log(JSON.stringify({ event: 'pdf_generated', docType: 'CLASS_LIST', schoolId, sectionId, rows: rows.length, sizeBytes: buffer.length }));
    const slug = classroomName.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'classroom';
    return { buffer, fileName: `${slug}_class-list_${printedOn}.pdf` };
  }
}
