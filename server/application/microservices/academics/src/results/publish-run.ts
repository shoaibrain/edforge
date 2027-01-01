import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { ResultCard } from '../common/entities/result-card.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';

export const RESULT_RUN_OPEN = 'RESULT_RUN_OPEN';
/** A run not heard from for this long died and may be taken over. */
export const RUN_STALE_MS = 60_000;

/**
 * One bulk publish of an exam. Until it is released its cards read as drafts
 * to everyone, so the single write that releases it is what families see. An
 * unreleased run keeps its id, so a late write by a run that lost its claim
 * stays unread and is picked up by the next one.
 */
export interface ResultPublishRun {
  tenantId: string;
  entityKey: string;
  entityType: 'RESULT_PUBLISH_RUN';
  runId: string;
  state: 'open' | 'released' | 'held';
  claimedAt: string;
  excludeStudentIds: string[];
  followUpDone: boolean;
  version: number;
}

type Reader = Pick<DynamoDBClientService, 'getItem'>;

export function readRun(ddb: Reader, client: DynamoDBDocumentClient, tenantId: string, schoolId: string, examId: string): Promise<ResultPublishRun | null> {
  return ddb.getItem<ResultPublishRun>(client, tenantId, EntityKeyBuilder.resultPublishRun(schoolId, examId), true);
}

/** The cards as they may be read now: those written by an unreleased run are drafts. */
export async function asReleased(ddb: Reader, client: DynamoDBDocumentClient, tenantId: string, cards: ResultCard[]): Promise<ResultCard[]> {
  const runs = new Map<string, Promise<ResultPublishRun | null>>();
  return Promise.all(cards.map(async (card) => {
    if (card.status !== 'published' || !card.publishRunId) return card;
    const key = `${card.schoolId}#${card.examId}`;
    if (!runs.has(key)) runs.set(key, readRun(ddb, client, tenantId, card.schoolId, card.examId));
    const run = await runs.get(key)!;
    return isUnreleased(run, card.publishRunId) ? asDraft(card) : card;
  }));
}

export function isUnreleased(run: ResultPublishRun | null, runId: string | undefined): boolean {
  return !!run && run.state !== 'released' && run.runId === runId;
}

export function asDraft(card: ResultCard): ResultCard {
  return { ...card, status: 'draft', publishedAt: null, publishedBy: null };
}
