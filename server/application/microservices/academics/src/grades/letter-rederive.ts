/**
 * ACAD-4.B06 (#1249.4) — after a school's default grading policy changes, its
 * non-final grades get their letter, grade points and pass state from the new
 * bands. A grade stores them when a mark is recorded, so without this the
 * gradebook keeps the old bands' letters until the next mark. Finalized grades
 * keep theirs. The numeric grade is not recalculated: only what the bands
 * decide changes, with the same band lookup the grade calculation uses
 * (S1.B12 `letterBandFor`).
 *
 * The policy write queues one outbox item in its own transaction; the worker
 * reads every grade of the school (all pages) on the function's own role.
 * Staged behind `acadRederiveLetters` (POL-A3 recommended default, unsigned):
 * off queues nothing, warn counts the grades that would change without writing,
 * enforce writes. A grade written meanwhile is left to its own calculation.
 */
import { Logger } from '@nestjs/common';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { letterBandFor, numericBands } from '@aibrains/shared-types';
import { decodeKey, forEachQueryPage, newOutboxItem, queryEveryPage, recordCoreMetric, type OutboxItem, academicFlag } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';
import type { Grade } from '../common/entities/grade.entity';
import { defaultSelectionKey, type GradingPolicyEntity } from '../common/entities/grading-policy.entity';
import { hasScoredAssignment } from './grading-policy-math';

export const REDERIVE_GRADE_LETTERS = 'REDERIVE_GRADE_LETTERS';

export interface RederiveLettersPayload extends Record<string, unknown> {
  schoolId: string;
  policyId: string;
}

export function rederiveLettersItem(tenantId: string, payload: RederiveLettersPayload, now: Date = new Date()): OutboxItem<RederiveLettersPayload> {
  return newOutboxItem<RederiveLettersPayload>(tenantId, REDERIVE_GRADE_LETTERS, payload, now);
}

export async function rederiveLettersQueued(tenantId: string): Promise<boolean> {
  const mode = await academicFlag('acadRederiveLetters', tenantId);
  return mode === 'warn' || mode === 'enforce';
}

type Derived = Pick<Grade, 'letterGrade' | 'gpaPoints' | 'isPassing'> & { categoryGrades?: Grade['categoryGrades'] };

/** What the policy's bands give a non-final grade, its per-category letters included, or undefined when nothing changes. */
export function rederivedLetters(
  grade: Pick<Grade, 'numericGrade' | 'letterGrade' | 'gpaPoints' | 'isPassing' | 'isFinal' | 'assignments' | 'categoryGrades'>,
  policy: Pick<GradingPolicyEntity, 'letterGrades' | 'minimumPassingGrade'>,
): Derived | undefined {
  if (grade.isFinal) return undefined;
  if (!(grade.assignments ?? []).filter((a) => !a.isExcused).some(hasScoredAssignment)) return undefined;
  const bandOf = (percent: number) => letterBandFor(percent, { letterGrades: policy.letterGrades ?? [] }) ?? numericBands(policy.letterGrades).at(-1);
  const numeric = grade.numericGrade;
  if (typeof numeric !== 'number') return undefined;
  const band = bandOf(numeric);
  const mark = policy.minimumPassingGrade;
  const next: Derived = { letterGrade: band?.letter, gpaPoints: band?.gpaPoints, isPassing: typeof mark === 'number' ? numeric >= mark : null };
  const categories = grade.categoryGrades ?? [];
  const relettered = categories.map((c) => (c.letterGrade === undefined ? c : { ...c, letterGrade: bandOf(c.percentage)?.letter }));
  const categoriesChanged = relettered.some((c, i) => c.letterGrade !== categories[i].letterGrade);
  if (categoriesChanged) next.categoryGrades = relettered;
  const same = next.letterGrade === (grade.letterGrade ?? undefined) && next.gpaPoints === (grade.gpaPoints ?? undefined) && next.isPassing === grade.isPassing;
  return same && !categoriesChanged ? undefined : next;
}

function isPayload(p: unknown): p is RederiveLettersPayload {
  const v = p as Partial<RederiveLettersPayload> | null;
  return !!v && typeof v.schoolId === 'string' && !!v.schoolId && typeof v.policyId === 'string' && !!v.policyId;
}

export interface RederiveOutcome {
  mode: string;
  checked: number;
  changed: number;
  skipped?: 'policy-not-default';
}

export class GradeLetterRederiver {
  private readonly logger = new Logger(GradeLetterRederiver.name);

  constructor(private readonly ddb: DynamoDBClientService) {}

  /**
   * The policy the gradebook calculates with, as GradingPolicyService reads it:
   * the school's selection row, else the first active legacy default by name.
   * In a legacy school with several defaults, editing one that is not this
   * must not re-letter its grades (ACAD-REVIEW-36).
   */
  private async effectiveDefaultId(client: Parameters<DynamoDBClientService['getItem']>[0], tenantId: string, schoolId: string): Promise<string | undefined> {
    const selection = await this.ddb.getItem<{ policyId: string }>(client, tenantId, defaultSelectionKey(schoolId), true);
    if (selection) return selection.policyId;
    const defaults = await queryEveryPage<GradingPolicyEntity>(async (startKey, limit) => {
      const page = await this.ddb.query<GradingPolicyEntity>(
        client, tenantId, `GRADEPOLICY#${schoolId}#`, 'isActive = :true AND isDefault = :true', { ':true': true }, undefined, limit, startKey, true,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    return defaults.sort((a, b) => (a.gsi1sk < b.gsi1sk ? -1 : a.gsi1sk > b.gsi1sk ? 1 : 0))[0]?.policyId;
  }

  /** Delivers one queued re-derivation; a read or write error throws so the outbox retries it. */
  async handle(item: OutboxItem): Promise<RederiveOutcome | undefined> {
    if (!isPayload(item.payload)) {
      this.logger.error({ action: 'rederive_letters.malformed', outboxKey: item.entityKey });
      return undefined;
    }
    const mode = await academicFlag('acadRederiveLetters', item.tenantId);
    if (mode !== 'warn' && mode !== 'enforce') return { mode, checked: 0, changed: 0 };
    const { schoolId, policyId } = item.payload;
    const client = await this.ddb.getClientForJob(item.tenantId);
    const policy = await this.ddb.getItem<GradingPolicyEntity>(client, item.tenantId, EntityKeyBuilder.gradingPolicy(schoolId, policyId), true);
    // A later switch queued its own item; this one no longer describes the school.
    if (!policy || !policy.isDefault || policy.isActive === false
      || (await this.effectiveDefaultId(client, item.tenantId, schoolId)) !== policyId) {
      return { mode, checked: 0, changed: 0, skipped: 'policy-not-default' };
    }

    let checked = 0;
    let changed = 0;
    const table = this.ddb.getTableName();
    await forEachQueryPage<Grade>(async (startKey, limit) => {
      const page = await this.ddb.queryGSI<Grade>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(item.tenantId, schoolId), 'GRADE#', 'begins_with',
        'attribute_not_exists(isFinal) OR isFinal = :false', { ':false': false }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    }, async (grades) => {
      for (const grade of grades) {
        checked++;
        const next = rederivedLetters(grade, policy);
        if (!next) continue;
        changed++;
        if (mode !== 'enforce') continue;
        try {
          await client.send(new UpdateCommand({
            TableName: table,
            Key: { tenantId: item.tenantId, entityKey: grade.entityKey },
            UpdateExpression: `SET letterGrade = :letter, gpaPoints = :points, isPassing = :passing, lastCalculatedAt = :now, version = if_not_exists(version, :zero) + :one${next.categoryGrades ? ', categoryGrades = :categories' : ''}`,
            ConditionExpression: `(attribute_not_exists(isFinal) OR isFinal = :false) AND ${grade.version === undefined ? 'attribute_not_exists(version)' : 'version = :version'}`,
            ExpressionAttributeValues: {
              ':letter': next.letterGrade ?? null, ':points': next.gpaPoints ?? null, ':passing': next.isPassing,
              ':now': new Date().toISOString(), ':zero': 0, ':one': 1, ':false': false, ...(next.categoryGrades && { ':categories': next.categoryGrades }),
              ...(grade.version !== undefined && { ':version': grade.version }),
            },
          }));
        } catch (err) {
          if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
          changed--;
        }
      }
    });
    recordCoreMetric('AcadRederiveLetters', { service: 'academics', Mode: mode });
    this.logger.log({ action: 'rederive_letters.done', schoolId, policyId, mode, checked, changed });
    return { mode, checked, changed };
  }
}
