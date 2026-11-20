import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { flag, flaggedRefusal } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities';
import { resolveLearningStandards } from './learning-standards.service';
import { assertStandardsOn } from './standards-common';

export interface AlignmentField {
  /** The request field, for the error and the log. */
  field: string;
  route: string;
}

/**
 * ACAD-8.B04/B05 (#1255.4, #1255.5) — an alignment (a course, a classwork
 * item, an exam paper, a gradebook entry) holds learning standard ids of the
 * school's own catalogue, nothing copied.
 */
@Injectable()
export class StandardAlignmentService {
  private readonly logger = new Logger(StandardAlignmentService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  /** A new alignment field: it needs `acadStandards` on and the school's own ids. */
  async check(client: DynamoDBDocumentClient, schoolId: string, ids: string[] | null | undefined, context: RequestContext, at: AlignmentField): Promise<void> {
    if (!ids?.length) return;
    await assertStandardsOn();
    const { missing } = await resolveLearningStandards(this.dynamoDBClient, client, schoolId, ids, context);
    if (!missing.length) return;
    this.logger.warn(`unknown learning standards route=${at.route} field=${at.field} count=${missing.length}`);
    throw new BadRequestException({ code: 'LEARNING_STANDARD_UNKNOWN', message: 'Align to standards of this school\'s catalogue', meta: { field: at.field, learningStandardIds: missing } });
  }

  /** Copied `course.standards[]` labels, staged by `acadStandardIds`: warn logs, enforce refuses. */
  async checkCopiedCourseStandards(standards: unknown[] | undefined, route: string): Promise<void> {
    if (!standards?.length) return;
    const mode = (await flag('academics', 'acadStandardIds')) ?? 'off';
    if (mode !== 'warn' && mode !== 'enforce') return;
    this.logger.warn(`copied course standards route=${route} mode=${mode} count=${standards.length}`);
    if (flaggedRefusal(mode, 'AcadCourseStandardsCopied', { service: 'academics', route })) {
      throw new BadRequestException({ code: 'COURSE_STANDARDS_COPIED', message: 'Align a course by learningStandardIds; standards[] copies labels', meta: { field: 'standards' } });
    }
  }
}
