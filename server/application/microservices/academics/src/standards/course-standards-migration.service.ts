import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { CourseStandardsMigrationResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { Course, CourseStandard } from '../common/entities/course.entity';
import type { RequestContext } from '../common/entities/base.entity';
import { ContentStandardsService } from './content-standards.service';
import { LearningStandardsService, type LearningStandardEntity } from './learning-standards.service';
import { assertStandardsOn, normalise, type TransactItem } from './standards-common';

type CourseReport = NonNullable<CourseStandardsMigrationResponseDto['courses']>[number];

/**
 * ACAD-8.B04 (#1255.4) — moves a school's courses from copied
 * `standards[]` labels to `learningStandardIds`. An entry whose `standardId`
 * is a catalogue id, or whose code names exactly one of the school's
 * standards (narrowed by the framework title when several do), becomes that
 * id; the rest stay in `standards[]` and are reported. Each course is one
 * audited write bound to the version read. A dry run is allowed while
 * `acadStandards` is off. The answer is counts unless the caller asks for
 * the per-course detail.
 */
@Injectable()
export class CourseStandardsMigrationService {
  private readonly logger = new Logger(CourseStandardsMigrationService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly contentStandards: ContentStandardsService,
    private readonly learningStandards: LearningStandardsService,
  ) {}

  async migrate(schoolId: string, dryRun: boolean, context: RequestContext, detail = false): Promise<CourseStandardsMigrationResponseDto> {
    if (!dryRun) await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const courses = (await queryEveryPage<Course>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<Course>(client, context.tenantId, `COURSE#${schoolId}#`, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })).filter((c) => c.entityType === 'COURSE' && (c.standards?.length ?? 0) > 0);
    const catalogue = await this.learningStandards.all(client, schoolId, context);
    const titles = new Map((await this.contentStandards.list(schoolId, context)).items.map((f) => [f.contentStandardId, normalise(f.title)]));
    const byId = new Map(catalogue.map((s) => [s.learningStandardId, s]));
    const byCode = new Map<string, LearningStandardEntity[]>();
    for (const s of catalogue) {
      const key = normalise(s.learningStandardItemCode);
      byCode.set(key, [...(byCode.get(key) ?? []), s]);
    }
    const match = (entry: CourseStandard): LearningStandardEntity | 'not_found' | 'ambiguous' => {
      const direct = byId.get(entry.standardId);
      if (direct) return direct;
      const candidates = byCode.get(normalise(entry.standardCode ?? '')) ?? [];
      if (candidates.length === 1) return candidates[0];
      if (!candidates.length) return 'not_found';
      const framework = normalise(entry.framework ?? '');
      const narrowed = candidates.filter((s) => {
        const title = titles.get(s.contentStandardId);
        return !!title && !!framework && (framework.includes(title) || title.includes(framework));
      });
      return narrowed.length === 1 ? narrowed[0] : 'ambiguous';
    };

    const reports: CourseReport[] = [];
    let migrated = 0;
    for (const course of courses) {
      const report: CourseReport = { courseId: course.courseId, courseCode: course.courseCode, matched: [], unmatched: [] };
      const kept: CourseStandard[] = [];
      for (const entry of course.standards ?? []) {
        const found = match(entry);
        if (typeof found === 'string') {
          report.unmatched.push({ standardCode: entry.standardCode, reason: found });
          kept.push(entry);
        } else report.matched.push({ standardCode: entry.standardCode, learningStandardId: found.learningStandardId });
      }
      reports.push(report);
      if (dryRun || !report.matched.length) continue;
      const ids = [...new Set([...(course.learningStandardIds ?? []), ...report.matched.map((m) => m.learningStandardId)])];
      await this.write(client, schoolId, course, ids, kept, context);
      migrated++;
    }
    this.logger.log(`course standards migration: schoolId=${schoolId} dryRun=${dryRun} courses=${courses.length} migrated=${migrated}`);
    const entries = reports.flatMap((r) => r.unmatched);
    return {
      dryRun,
      coursesWithCopiedStandards: courses.length,
      migrated,
      matched: reports.reduce((n, r) => n + r.matched.length, 0),
      notFound: entries.filter((u) => u.reason === 'not_found').length,
      ambiguous: entries.filter((u) => u.reason === 'ambiguous').length,
      ...(detail && { courses: reports }),
    };
  }

  private async write(client: Parameters<DynamoDBClientService['getItem']>[0], schoolId: string, course: Course, ids: string[], kept: CourseStandard[], context: RequestContext): Promise<void> {
    const now = new Date().toISOString();
    const item: TransactItem = {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: course.entityKey },
        UpdateExpression: `SET learningStandardIds = :ids, updatedAt = :now, updatedBy = :by, #version = #version + :one${kept.length ? ', #standards = :kept' : ''}${kept.length ? '' : ' REMOVE #standards'}`,
        ConditionExpression: '#version = :v',
        ExpressionAttributeNames: { '#version': 'version', '#standards': 'standards' },
        ExpressionAttributeValues: { ':ids': ids, ':now': now, ':by': context.userId, ':one': 1, ':v': course.version, ...(kept.length && { ':kept': kept }) },
      },
    };
    try {
      await this.audit.commit(client, context, [item], [{
        schoolId,
        action: 'COURSE_STANDARDS_MIGRATED',
        target: { type: 'Course', id: course.courseId },
        before: { learningStandardIds: course.learningStandardIds ?? [], standards: (course.standards ?? []).map((s) => s.standardCode) },
        after: { learningStandardIds: ids, standards: kept.map((s) => s.standardCode) },
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'COURSE_CHANGED', message: 'A course changed during the migration; run it again (courses already moved are kept)', meta: { courseId: course.courseId } });
      }
      throw error;
    }
  }
}
