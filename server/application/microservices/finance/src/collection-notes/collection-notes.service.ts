import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { CollectionNoteEntity, COLLECTION_NOTE_PREFIX, createCollectionNoteEntity, isLiveNote } from '../common/entities/collection-note.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { addDays, daysBetween } from '../common/utils/school-days';
import { collectionOf, noteToDto, type CollectionNoteDto } from './promise-state';
import { localIsoDate } from '@app/common-utils';
import type { CollectionNote, CreateCollectionNoteDto } from '@aibrains/shared-types';

/** A promise further out than this is not a promise to follow up on. */
export const MAX_PROMISE_DAYS = 90;

/** The school's notes, newest first, up to the ceiling; undefined when there are more. */
export async function readSchoolNotes(
  dynamo: DynamoDBClientService,
  client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
  tenantId: string,
  schoolId: string,
  ceiling = 4000,
): Promise<CollectionNoteEntity[] | undefined> {
  const pk = GSIKeyBuilder.schoolScope(tenantId, schoolId);
  const out: CollectionNoteEntity[] = [];
  let cursor: string | undefined;
  do {
    const page = await dynamo.queryGSI<CollectionNoteEntity>(
      client, 'GSI1', pk, COLLECTION_NOTE_PREFIX, 'begins_with', undefined, undefined, undefined, 500, true, decodeCursor(cursor),
    );
    out.push(...page.items.filter(isLiveNote));
    if (out.length > ceiling) return undefined;
    cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
  } while (cursor);
  return out;
}

@Injectable()
export class CollectionNotesService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async create(schoolId: string, dto: CreateCollectionNoteDto, context: RequestContext): Promise<CollectionNote> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client, context.tenantId, EntityKeyBuilder.billingAccount(schoolId, dto.studentId),
    );
    if (!account) throw new NotFoundException(`No billing account for student ${dto.studentId}`);

    let data: Parameters<typeof createCollectionNoteEntity>[2];
    if (dto.kind === 'notice') {
      data = { kind: 'notice', studentId: dto.studentId, channel: dto.channel, text: dto.text };
    } else if (dto.kind === 'promise') {
      const today = localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null));
      const ahead = daysBetween(today, dto.promisedDate);
      if (Number.isNaN(ahead) || ahead < 0 || ahead > MAX_PROMISE_DAYS) {
        throw new BadRequestException({
          code: 'COLLECTION_PROMISE_DATE_INVALID',
          message: `A promise date must be from today (${today}) to ${addDays(today, MAX_PROMISE_DAYS)}.`,
        });
      }
      data = { kind: 'promise', studentId: dto.studentId, amount: dto.amount, promisedDate: dto.promisedDate, text: dto.text, totalPaidAtPromise: account.totalPaid ?? 0 };
    } else {
      const existing = (await this.studentNotes(client, context.tenantId, schoolId, dto.studentId)).find((n) => n.noteId === dto.promiseId && n.kind === 'promise');
      if (!existing) throw new NotFoundException(`No promise ${dto.promiseId} for this student`);
      data = { kind: 'promise_cancelled', studentId: dto.studentId, promiseId: dto.promiseId, text: dto.text };
    }
    const entity = createCollectionNoteEntity(context.tenantId, schoolId, data, context.userId);
    await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    return noteToDto(entity);
  }

  /** A student's notes, newest first, with each promise's state today. */
  async list(schoolId: string, studentId: string, context: RequestContext, limit = 50): Promise<{ items: CollectionNoteDto[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [notes, account, tz] = await Promise.all([
      this.studentNotes(client, context.tenantId, schoolId, studentId),
      this.dynamoDBClient.getItem<BillingAccountEntity>(client, context.tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId)),
      this.identityClient.getTenantTimezone(context).catch(() => null),
    ]);
    const { states } = collectionOf(notes, account?.totalPaid ?? 0, localIsoDate(tz));
    const items = [...notes]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.min(Math.max(1, limit), 200))
      .map((n) => noteToDto(n, states.get(n.noteId)));
    return { items };
  }

  private async studentNotes(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    schoolId: string,
    studentId: string,
  ): Promise<CollectionNoteEntity[]> {
    const out: CollectionNoteEntity[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<CollectionNoteEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `${COLLECTION_NOTE_PREFIX}${studentId}#`, 'begins_with',
        undefined, undefined, undefined, 200, true, decodeCursor(cursor),
      );
      out.push(...page.items.filter(isLiveNote));
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor && out.length < 1000);
    return out;
  }
}
