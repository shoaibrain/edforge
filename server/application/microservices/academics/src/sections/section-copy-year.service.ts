/**
 * Year rollover: copy a year's classrooms into the next year (#1944, plan gap 2).
 *
 * POST /academics/sections?mode=copy-year
 *   `dryRun: true` lists, per classroom of the source year, whether the new
 *   year already has it (same course and section letter) and which class
 *   teacher it had. Nothing is written. The principal then picks what to make
 *   and whether each keeps its teacher; nothing the school set is copied
 *   silently (plan doc §6.3).
 *   `dryRun: false` with `sections` makes the picked classrooms through the
 *   ordinary create path, so every section rule still applies. A classroom
 *   that already exists is skipped, so a retry converges; past the time budget
 *   the rest come back in `remaining` for the next call.
 * POST /academics/sections?mode=copy-year-undo
 *   Retires classrooms the copy made while they are unedited and empty.
 *
 * The timetable, co-teachers and term are not copied: the term belongs to the
 * old year, and a timetable is set again once the teachers are known.
 * Behind the academics flag `acadRolloverSections`.
 */
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { academicFlag } from '@app/common-utils';
import type { SectionResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { CourseSection, EntityKeyBuilder, RequestContext } from '../common/entities';
import { SectionsService } from './sections.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';

/** Stop starting new creates past this, so one call stays under the 29 s API Gateway limit. */
export const COPY_BUDGET_MS = 18 * 1000;
const PAGE = 200;
const MAX_PAGES = 15;

export const copyYearSchema = z.object({
  schoolId: z.string().uuid(),
  fromYearId: z.string().uuid(),
  toYearId: z.string().uuid(),
  dryRun: z.boolean().default(true),
  sections: z.array(z.object({
    sourceSectionId: z.string().uuid(),
    keepTeacher: z.boolean().default(false),
  }).strict()).max(300).optional(),
}).strict().refine((d) => d.fromYearId !== d.toYearId, { message: 'fromYearId and toYearId must differ', path: ['toYearId'] })
  .refine((d) => d.dryRun || (d.sections?.length ?? 0) > 0, { message: 'sections is required unless dryRun', path: ['sections'] });
export type CopyYearDto = z.infer<typeof copyYearSchema>;

export const copyYearUndoSchema = z.object({
  schoolId: z.string().uuid(),
  toYearId: z.string().uuid(),
  sectionIds: z.array(z.string().uuid()).min(1).max(300),
}).strict();
export type CopyYearUndoDto = z.infer<typeof copyYearUndoSchema>;

export interface CopyYearProposalItem {
  sourceSectionId: string;
  courseId: string;
  courseName?: string;
  gradeLevel?: string;
  sectionNumber: string;
  sectionName?: string;
  maxEnrollment: number;
  sourceStatus: 'open' | 'closed';
  teacherId?: string;
  teacherName?: string;
  action: 'create' | 'exists';
  existingSectionId?: string;
}

export interface CopyYearResult {
  dryRun: boolean;
  fromYearId: string;
  toYearId: string;
  proposal?: CopyYearProposalItem[];
  created: Array<{ sourceSectionId: string; sectionId: string; keptTeacher: boolean }>;
  existing: Array<{ sourceSectionId: string; sectionId: string }>;
  failed: Array<{ sourceSectionId: string; code: string; message: string }>;
  remaining: string[];
}

export interface CopyYearUndoResult {
  retired: string[];
  refused: Array<{ sectionId: string; code: string; message: string }>;
}

const keyOf = (s: { courseId?: string; sectionNumber: string }) => `${s.courseId}#${s.sectionNumber.trim().toUpperCase()}`;

function errorOf(err: unknown): { code: string; message: string } {
  const e = err as { name?: string; message?: string; response?: { code?: string; errorCode?: string; message?: string } };
  return {
    code: String(e?.response?.code ?? e?.response?.errorCode ?? e?.name ?? 'ERROR').slice(0, 80),
    message: String(typeof e?.response?.message === 'string' ? e.response.message : e?.message ?? 'Unknown error').slice(0, 300),
  };
}

@Injectable()
export class SectionCopyYearService {
  private readonly logger = new Logger(SectionCopyYearService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly sections: SectionsService,
    private readonly identityClient: IdentityClientService,
    private readonly events: AcademicsEventsService,
  ) {}

  protected now(): number {
    return Date.now();
  }

  private async assertEnabled(context: RequestContext): Promise<void> {
    if ((await academicFlag('acadRolloverSections', context.tenantId)) !== 'enforce') {
      throw new NotFoundException({ code: 'ROLLOVER_SECTIONS_OFF', message: 'Not found' });
    }
  }

  async copyYear(dto: CopyYearDto, context: RequestContext): Promise<CopyYearResult> {
    await this.assertEnabled(context);
    const started = this.now();
    const [source, target] = await Promise.all([
      this.yearSections(dto.schoolId, dto.fromYearId, context),
      this.yearSections(dto.schoolId, dto.toYearId, context),
    ]);
    const inTarget = new Map(target.map((s) => [keyOf(s), s]));
    const result: CopyYearResult = {
      dryRun: dto.dryRun, fromYearId: dto.fromYearId, toYearId: dto.toYearId, created: [], existing: [], failed: [], remaining: [],
    };

    if (dto.dryRun) {
      result.proposal = source
        .map((s): CopyYearProposalItem => {
          const there = inTarget.get(keyOf(s));
          return {
            sourceSectionId: s.sectionId,
            courseId: s.courseId,
            ...(s.courseName ? { courseName: s.courseName } : {}),
            ...(s.gradeLevel ? { gradeLevel: s.gradeLevel } : {}),
            sectionNumber: s.sectionNumber,
            ...(s.sectionName ? { sectionName: s.sectionName } : {}),
            maxEnrollment: s.maxEnrollment,
            sourceStatus: s.status === 'closed' ? 'closed' : 'open',
            ...(s.primaryTeacherId ? { teacherId: s.primaryTeacherId } : {}),
            ...(s.primaryTeacherName ? { teacherName: s.primaryTeacherName } : {}),
            action: there ? 'exists' : 'create',
            ...(there ? { existingSectionId: there.sectionId } : {}),
          };
        })
        .sort((a, b) => (a.gradeLevel ?? '').localeCompare(b.gradeLevel ?? '') || a.sectionNumber.localeCompare(b.sectionNumber));
      return result;
    }

    const byId = new Map(source.map((s) => [s.sectionId, s]));
    const picks = dto.sections ?? [];
    for (let i = 0; i < picks.length; i++) {
      const pick = picks[i];
      if (this.now() - started > COPY_BUDGET_MS) {
        result.remaining = picks.slice(i).map((p) => p.sourceSectionId);
        break;
      }
      const src = byId.get(pick.sourceSectionId);
      if (!src) {
        result.failed.push({ sourceSectionId: pick.sourceSectionId, code: 'SOURCE_SECTION_NOT_IN_YEAR', message: 'Not a classroom of the source year.' });
        continue;
      }
      const there = inTarget.get(keyOf(src));
      if (there) {
        result.existing.push({ sourceSectionId: src.sectionId, sectionId: there.sectionId });
        continue;
      }
      const keepTeacher = pick.keepTeacher && !!src.primaryTeacherId;
      try {
        const made = await this.sections.createSection({
          courseId: src.courseId,
          schoolId: dto.schoolId,
          academicYearId: dto.toYearId,
          sectionNumber: src.sectionNumber,
          ...(src.sectionName ? { sectionName: src.sectionName } : {}),
          ...(src.gradeLevel ? { gradeLevel: src.gradeLevel } : {}),
          maxEnrollment: src.maxEnrollment,
          ...(src.roomId ? { roomId: src.roomId } : {}),
          ...(src.locationId ? { locationId: src.locationId } : {}),
          ...(src.educationalEnvironment ? { educationalEnvironment: src.educationalEnvironment } : {}),
          ...(src.instructionLanguage ? { instructionLanguage: src.instructionLanguage } : {}),
          ...(src.keepsDailyRegister !== undefined ? { keepsDailyRegister: src.keepsDailyRegister } : {}),
          ...(keepTeacher ? { primaryTeacherId: src.primaryTeacherId } : {}),
        } as never, context);
        inTarget.set(keyOf(src), made);
        result.created.push({ sourceSectionId: src.sectionId, sectionId: made.sectionId, keptTeacher: keepTeacher });
      } catch (err) {
        result.failed.push({ sourceSectionId: src.sectionId, ...errorOf(err) });
      }
    }
    this.logger.log(
      `copy-year school=${dto.schoolId} ${dto.fromYearId}->${dto.toYearId}: created=${result.created.length} ` +
      `existing=${result.existing.length} failed=${result.failed.length} remaining=${result.remaining.length}`,
    );
    return result;
  }

  /** Retire classrooms the copy made, each only while it is unedited (version 1), live and has no students. */
  async undo(dto: CopyYearUndoDto, context: RequestContext): Promise<CopyYearUndoResult> {
    await this.assertEnabled(context);
    await this.assertMayDelete(dto.schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const out: CopyYearUndoResult = { retired: [], refused: [] };
    const now = new Date(this.now()).toISOString();
    for (const sectionId of [...new Set(dto.sectionIds)]) {
      const key = EntityKeyBuilder.section(dto.schoolId, sectionId);
      const row = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, key);
      if (!row || row.isActive === false) { out.retired.push(sectionId); continue; }
      if (row.academicYearId !== dto.toYearId) { out.refused.push({ sectionId, code: 'SECTION_OTHER_YEAR', message: 'Not a classroom of that year.' }); continue; }
      if ((row.currentEnrollment ?? 0) > 0) { out.refused.push({ sectionId, code: 'SECTION_HAS_STUDENTS', message: 'The classroom has students.' }); continue; }
      if ((row.version ?? 1) !== 1) { out.refused.push({ sectionId, code: 'SECTION_EDITED', message: 'The classroom was edited after the copy.' }); continue; }
      try {
        await this.dynamoDBClient.updateItem(
          client, context.tenantId, key,
          'SET isActive = :false, deletedAt = :now, deletedBy = :by, updatedAt = :now, updatedBy = :by, #v = #v + :one',
          { ':false': false, ':now': now, ':by': context.userId, ':one': 1, ':first': 1, ':none': 0 },
          'attribute_exists(entityKey) AND #v = :first AND (attribute_not_exists(currentEnrollment) OR currentEnrollment = :none)',
          { '#v': 'version' },
        );
        out.retired.push(sectionId);
        this.events.publishSectionDeleted(context.tenantId, sectionId, row.courseId, dto.schoolId)
          .catch((e) => this.logger.error('Failed to publish SectionDeleted event', e));
      } catch (err) {
        if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') throw err;
        out.refused.push({ sectionId, code: 'SECTION_CHANGED', message: 'The classroom changed during the undo.' });
      }
    }
    return out;
  }

  /** The route is guarded by scheduling:create; retiring a classroom is a delete, so it needs what DELETE /sections/:id needs. */
  private async assertMayDelete(schoolId: string, context: RequestContext): Promise<void> {
    if (context.role === 'TenantAdmin') return;
    const result = await this.identityClient.checkPermission(context.userId, 'scheduling', 'delete', schoolId, context);
    if (!result.allowed) throw new ForbiddenException('Permission denied: scheduling:delete');
  }

  private async yearSections(schoolId: string, yearId: string, context: RequestContext): Promise<Array<SectionResponseDto & Partial<CourseSection>>> {
    const out: Array<SectionResponseDto & Partial<CourseSection>> = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.sections.listSections(schoolId, context, PAGE, cursor, { academicYearId: yearId });
      out.push(...(res.items as Array<SectionResponseDto & Partial<CourseSection>>));
      if (!res.hasMore || !res.lastEvaluatedKey) return out.filter((s) => !!s.courseId);
      cursor = res.lastEvaluatedKey;
    }
    throw new ConflictException({ code: 'COPY_YEAR_TOO_MANY_SECTIONS', message: `More than ${PAGE * MAX_PAGES} classrooms in one year.` });
  }
}
