import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { getArchetypeDefaults, type ExamPatternKey } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../../common/services/tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from '../../common/services/resolve-archetype';
import { GSIKeyBuilder, type RequestContext } from '../../common/entities/base.entity';
import type { Course, CourseSection } from '../../common/entities/course.entity';
import { sectionOperational } from '../../common/section-operational';
import { buildExamSetupPreview, type ExamSetupPreview } from './exam-setup-preview';
import { presetsFor, resolveMarks, type ExamSetupPreset, type ExamSetupPresetComponent, type ResolvedExamMarks } from './exam-setup-presets';
import type { ExamSetupPreviewDto } from './exam-setup-preview.dto';

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

const DEFAULT_MAX_MARKS = 100;

/**
 * #1865 — a read-only dry run of an exam setup and the archetype's mark presets.
 * Nothing here writes; the exam and its papers are still created through the
 * existing exam routes. 404 EXAM_SETUP_PREVIEW_DISABLED until
 * `acadExamSetupPreview` is on for the tenant.
 */
@Injectable()
export class ExamSetupPreviewService {
  private readonly logger = new Logger(ExamSetupPreviewService.name);
  private metadataReader?: TenantMetadataReaderService;

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
  ) {}

  async presets(schoolId: string, context: RequestContext): Promise<{ archetype: string | null; passPercent: number | null; presets: Array<Omit<ExamSetupPreset, 'components'> & ResolvedExamMarks> }> {
    await this.assertOn(context);
    await this.schoolOrThrow(schoolId, context);
    const { archetype, passPercent, pattern } = await this.archetypeRules(context.tenantId);
    const presets = presetsFor(archetype)
      .filter((p) => !pattern || pattern.includes(p.examType))
      .map(({ presetId, examType, name, ...marks }) => ({ presetId, examType, name, ...resolveMarks(marks, passPercent) }));
    return { archetype: archetype ?? null, passPercent: passPercent ?? null, presets };
  }

  async preview(dto: ExamSetupPreviewDto, context: RequestContext): Promise<ExamSetupPreview & { presetId: string | null }> {
    await this.assertOn(context);
    const school = await this.schoolOrThrow(dto.schoolId, context);
    const year = await this.identity.getAcademicYear(dto.schoolId, dto.academicYearId, context);
    if (!year) {
      throw new NotFoundException({ code: 'ACADEMIC_YEAR_NOT_FOUND', message: 'The academic year was not found at this school' });
    }
    const { archetype, passPercent, pattern } = await this.archetypeRules(context.tenantId);

    const preset = this.pickPreset(archetype, dto);
    const marks = resolveMarks(
      dto.maxMarks !== undefined
        ? { maxMarks: dto.maxMarks, passingMarks: dto.passingMarks, components: dto.components as ExamSetupPresetComponent[] | undefined }
        : { maxMarks: preset?.maxMarks ?? DEFAULT_MAX_MARKS, passingMarks: dto.passingMarks, components: preset?.components },
      passPercent,
    );

    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const [courses, sections] = await Promise.all([
      this.schoolRows<Course>(client, context.tenantId, dto.schoolId, 'COURSE#', 'entityType = :entityType', { ':entityType': 'COURSE' }),
      this.schoolRows<CourseSection>(client, context.tenantId, dto.schoolId, 'SECTION#',
        'entityType = :entityType AND academicYearId = :yearId', { ':entityType': 'SECTION', ':yearId': dto.academicYearId }),
    ]);

    const result = buildExamSetupPreview({
      examType: dto.examType,
      pattern,
      gradeLevels: dto.gradeLevels,
      enabledGrades: school.enabledGradeLevels,
      courses,
      sections: sections.filter((s) => sectionOperational(s)),
      academicYearId: dto.academicYearId,
      courseIds: dto.courseIds,
      marks,
    });
    return { ...result, presetId: dto.maxMarks === undefined ? preset?.presetId ?? null : null };
  }

  private pickPreset(archetype: string | undefined, dto: ExamSetupPreviewDto): ExamSetupPreset | undefined {
    const presets = presetsFor(archetype);
    if (dto.presetId) {
      const chosen = presets.find((p) => p.presetId === dto.presetId);
      if (!chosen) throw new NotFoundException({ code: 'EXAM_SETUP_PRESET_NOT_FOUND', message: `No preset ${dto.presetId} for this school` });
      return chosen;
    }
    return presets.find((p) => p.examType === dto.examType);
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadExamSetupPreview', context.tenantId))) {
      throw new NotFoundException({ code: 'EXAM_SETUP_PREVIEW_DISABLED', message: 'Exam setup preview is not turned on', meta: { flag: 'acadExamSetupPreview' } });
    }
  }

  private async schoolOrThrow(schoolId: string, context: RequestContext) {
    const school = await this.identity.getSchool(schoolId, context).catch((err: any) => {
      if (err?.response?.status === 404 || err?.status === 404) return null;
      throw err;
    });
    if (!school) throw new NotFoundException({ code: 'SCHOOL_NOT_FOUND', message: 'School not found' });
    return school;
  }

  private async archetypeRules(tenantId: string): Promise<{ archetype?: string; passPercent?: number; pattern: ExamPatternKey[] | null }> {
    const archetype = await resolveArchetypeOrDegrade(
      (this.metadataReader ??= new TenantMetadataReaderService()),
      tenantId,
      this.logger,
      'previewing with every exam type and the national pass line',
    );
    if (!archetype) return { pattern: null };
    try {
      const defaults = getArchetypeDefaults(archetype);
      return { archetype, passPercent: defaults.promotionDefaults.passingThresholdPct, pattern: [...defaults.examPattern] };
    } catch {
      return { archetype, pattern: null };
    }
  }

  private schoolRows<T>(client: Client, tenantId: string, schoolId: string, skPrefix: string, filter: string, values: Record<string, unknown>): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDb.queryGSI<T>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}
