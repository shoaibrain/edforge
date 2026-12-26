/**
 * #2392 — cover a class for one day: who is free, offer, accept.
 *
 * - A leader (`scheduling:edit`: tenant admin, principal, vice principal)
 *   reads who is free in a classroom's period today and offers the period to
 *   one or more of them.
 * - An offered teacher accepts. The first accept wins: one transaction moves
 *   the offer from `open` to `taken` on condition it is still open and writes
 *   the substitute's dated cover link. A later accept gets 409
 *   COVER_OFFER_TAKEN. The offerer can withdraw while it is still open.
 * - #2581: an accepted cover can be cancelled (`release`) until the period
 *   ends, by the tenant admin or the leader who offered it. The link stops
 *   counting, the substitute is told in the app, and the period needs cover
 *   again. The audit trail keeps who had it and who cancelled.
 * - With `acadCoverAssign` on too, a leader can give the period to one free
 *   teacher at once (also over an open offer) and ask again; a teacher who is
 *   asked or assigned is told.
 * - The cover link is valid for that date only. It shows on the timetable read
 *   as the period's cover and puts the classroom in the substitute's scope for
 *   that day (attendance, classwork). The classroom's staff is not changed.
 *
 * Messages: the release, and those `acadCoverAssign` adds. Off (404 COVER_OFFERS_DISABLED) until `acadCoverOffers` is on.
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import {
  TIMETABLE_PAGE_MAX,
  type CoverFreeResponseDto,
  type CoverOfferListQueryDto,
  type CoverOfferActionDto,
  type CoverOfferListResponseDto,
  type CoverOfferResponseDto,
  type CreateCoverOfferDto,
  type TimetablePeriodDto,
} from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage, asked } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService, type LeaveCoverRow } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { RequestContext } from '../common/entities/base.entity';
import { SectionTimetableService } from './section-timetable.service';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { freeForCover, signInOf, type CoverSignIn } from './cover-free';
import { CoverKeys, decodeOfferId, encodeOfferId, toCoverOfferDto, type CoverLinkEntity, type CoverOfferEntity } from './cover-offer.entity';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** School roles whose staff can be offered a class to cover. */
/** One "ask again" per offer in this long. */
const REMIND_EVERY_MS = 10 * 60_000;
const COVER_STAFF_ROLES = new Set(['teacher', 'substitute']);
const SIGNED_IN = new Set(['present', 'late', 'half_day']);
const STAFF_PAGE = 100;
const STAFF_PAGES = 20;

interface FreeDay {
  date: string;
  period: TimetablePeriodDto;
  free: ReturnType<typeof freeForCover>;
  signIn: CoverSignIn;
  periods: TimetablePeriodDto[];
  teachers: Map<string, string | null>;
}

const disabled = () => new NotFoundException({ code: 'COVER_OFFERS_DISABLED', message: 'Cover offers are not turned on for this school', meta: { flag: 'acadCoverOffers' } });
const assignDisabled = () => new NotFoundException({ code: 'COVER_ASSIGN_DISABLED', message: 'Assigning cover is not turned on for this school', meta: { flag: 'acadCoverAssign' } });
const busy = () => new ConflictException({ code: 'COVER_STAFF_BUSY', message: 'This teacher already covers another class in this period' });
const leadersOnly = () => new ForbiddenException({ code: 'COVER_LEADERS_ONLY', message: 'Only the principal, vice principal or an admin can do this.' });
const notFound = () => new NotFoundException({ code: 'COVER_OFFER_NOT_FOUND', message: 'Cover offer not found' });

function cancelledAt(error: unknown, index: number): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
}

const conditionFailed = (error: unknown) => (error as { name?: string })?.name === 'ConditionalCheckFailedException' || cancelledAt(error, 0);

@Injectable()
export class CoverOffersService {
  private readonly logger = new Logger(CoverOffersService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScope: DataScopeService,
    private readonly timetable: SectionTimetableService,
    private readonly audit: AcademicAuditService,
    private readonly messages: SystemMessagesService,
  ) {}

  /** `GET /academics/cover-offers` — the day's offers, or with `view=free` who is free in a period. */
  async list(query: CoverOfferListQueryDto, context: RequestContext): Promise<CoverOfferListResponseDto | CoverFreeResponseDto> {
    await this.assertOn(context);
    const today = await this.today(context);
    const date = query.date ?? today;
    const leader = await this.isLeader(query.schoolId, context);
    if (query.view === 'free') {
      if (!leader) throw leadersOnly();
      const day = await this.freeDay(query.schoolId, date, query.sectionId!, query.classPeriodId!, context);
      const extras = await academicFlagOn('acadCoverAssign', context.tenantId);
      return {
        schoolId: query.schoolId,
        date,
        period: { ...periodOf(day.period), ...(extras && periodExtras(day)) },
        signIn: day.signIn.source,
        free: extras ? day.free.map((f) => ({ ...f, freeUntil: freeUntil(day, f.staffId) })) : day.free,
      };
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<CoverOfferEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<CoverOfferEntity>(
        client, context.tenantId, CoverKeys.offerPrefix(query.schoolId, date), undefined, undefined, undefined, pageSize, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    let offers = rows.filter((r) => r.entityType === 'COVER_OFFER');
    if (!leader) {
      const own = await this.ownStaffId(context);
      offers = own ? offers.filter((o) => o.offeredToIds.includes(own)) : [];
    }
    const items = offers
      .sort((a, b) => (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99') || a.sectionName.localeCompare(b.sectionName) || a.offeredAt.localeCompare(b.offeredAt))
      .map(toCoverOfferDto);
    return { schoolId: query.schoolId, date, items };
  }

  /** `POST /academics/cover-offers` — offer a classroom's period today to free teachers. */
  async create(dto: CreateCoverOfferDto, context: RequestContext): Promise<CoverOfferResponseDto> {
    await this.assertOn(context);
    if (!(await this.isLeader(dto.schoolId, context))) throw leadersOnly();
    const tells = await academicFlagOn('acadCoverAssign', context.tenantId);
    if (dto.assign && !tells) throw assignDisabled();
    const today = await this.today(context);
    if (dto.date !== undefined && dto.date !== today) {
      throw new BadRequestException({ code: 'COVER_DATE_NOT_TODAY', message: 'A class can be offered for cover today only', meta: { fields: ['date'] } });
    }
    const staffIds = [...new Set(dto.staffIds)];
    const day = await this.freeDay(dto.schoolId, today, dto.sectionId, dto.classPeriodId, context);
    if (day.period.cover) {
      throw new ConflictException({ code: 'COVER_ALREADY_COVERED', message: 'This period already has a substitute', meta: { substituteStaffId: day.period.cover.substituteStaffId } });
    }
    const free = new Map(day.free.map((f) => [f.staffId, f]));
    const notFree = staffIds.filter((id) => !free.has(id));
    if (notFree.length) {
      throw new ConflictException({ code: 'COVER_STAFF_NOT_FREE', message: 'Some of these teachers are not free in this period', staffIds: notFree });
    }

    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const key = CoverKeys.offer(dto.schoolId, today, dto.sectionId, dto.classPeriodId);
    const existing = await this.dynamoDb.getItem<CoverOfferEntity>(client, context.tenantId, key, true);
    if (existing && existing.status !== 'withdrawn' && !(dto.assign && existing.status === 'open')) {
      throw new ConflictException({ code: 'COVER_OFFER_EXISTS', message: 'This period is already offered', offer: toCoverOfferDto(existing) });
    }
    const now = new Date().toISOString();
    const absent = day.period.staff.find((m) => m.role === 'primary')?.staffId ?? null;
    const asked = staffIds.map((staffId) => ({ staffId, name: free.get(staffId)?.name ?? null }));
    // Teachers already asked stay on an offer that is then assigned, so they see it was taken.
    const earlier = existing?.status === 'open' ? existing.offeredTo.filter((o) => !staffIds.includes(o.staffId)) : [];
    const row: CoverOfferEntity = {
      tenantId: context.tenantId,
      entityKey: key,
      entityType: 'COVER_OFFER',
      schoolId: dto.schoolId,
      date: today,
      sectionId: dto.sectionId,
      sectionName: day.period.sectionName,
      classPeriodId: dto.classPeriodId,
      periodName: day.period.periodName,
      startTime: day.period.startTime,
      endTime: day.period.endTime,
      absentStaffId: absent,
      offeredToIds: [...earlier.map((o) => o.staffId), ...staffIds],
      offeredTo: [...earlier, ...asked],
      status: dto.assign ? 'taken' : 'open',
      ...(dto.assign && { substituteStaffId: staffIds[0], substituteName: asked[0].name, acceptedAt: now }),
      offeredBy: context.userId,
      offeredAt: existing?.status === 'open' ? existing.offeredAt : now,
      createdAt: existing?.createdAt ?? now,
      createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (existing?.version ?? 0) + 1,
    };
    const put: TransactItem = {
      Put: {
        TableName: this.dynamoDb.getTableName(),
        Item: row,
        ...(existing
          ? { ConditionExpression: '#status = :was AND #version = :v', ExpressionAttributeNames: { '#status': 'status', '#version': 'version' }, ExpressionAttributeValues: { ':was': existing.status, ':v': existing.version } }
          : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
      },
    };
    const offerId = encodeOfferId(today, dto.sectionId, dto.classPeriodId);
    const items = dto.assign ? [put, this.linkPut(row, offerId, staffIds[0], asked[0].name, context, now)] : [put];
    try {
      await this.audit.commit(client, context, items, [{
        schoolId: dto.schoolId,
        action: dto.assign ? 'COVER_ASSIGNED' : 'COVER_OFFERED',
        target: { type: 'cover_offer', id: offerId },
        after: { date: today, sectionId: dto.sectionId, classPeriodId: dto.classPeriodId, offeredTo: staffIds, ...(dto.assign && { substituteStaffId: staffIds[0] }) },
      }]);
    } catch (error) {
      if (cancelledAt(error, 1)) throw busy();
      if (!cancelledAt(error, 0)) throw error;
      const now2 = await this.dynamoDb.getItem<CoverOfferEntity>(client, context.tenantId, key, true);
      throw new ConflictException({ code: 'COVER_OFFER_EXISTS', message: 'This period was offered by someone else just now', ...(now2 && { offer: toCoverOfferDto(now2) }) });
    }
    this.logger.log(`cover offer: ${dto.assign ? 'assigned' : 'offered'} school=${dto.schoolId} date=${today} staff=${staffIds.length}`);
    if (!tells) return toCoverOfferDto(row);
    if (dto.assign) {
      return { ...toCoverOfferDto(row), substituteNotified: await this.tell(row, 'cover.assigned', `${offerId.slice(-150)}:${row.version}`, staffIds, context) };
    }
    return { ...toCoverOfferDto(row), teachersNotified: await this.tell(row, 'cover.asked', `${offerId.slice(-150)}:${row.version}`, staffIds, context) };
  }

  /** The substitute's dated link. One class per teacher per period: a second one in the same period fails its condition. */
  private linkPut(offer: CoverOfferEntity, offerId: string, staffId: string, staffName: string | null, context: RequestContext, now: string): TransactItem {
    const link: CoverLinkEntity = {
      tenantId: context.tenantId,
      entityKey: CoverKeys.link(offer.schoolId, offer.date, staffId, offer.classPeriodId),
      entityType: 'COVER_LINK',
      schoolId: offer.schoolId,
      date: offer.date,
      staffId,
      staffName,
      sectionId: offer.sectionId,
      classPeriodId: offer.classPeriodId,
      offerId,
      absentStaffId: offer.absentStaffId,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    return { Put: { TableName: this.dynamoDb.getTableName(), Item: link, ConditionExpression: 'attribute_not_exists(entityKey) OR attribute_exists(releasedAt)' } };
  }

  /** `PATCH /academics/cover-offers/:offerId` — accept (an offered teacher), withdraw (a leader) or release. */
  async act(schoolId: string, offerId: string, action: CoverOfferActionDto['action'], context: RequestContext, version?: number, staffId?: string): Promise<CoverOfferResponseDto> {
    await this.assertOn(context);
    const { date, sectionId, classPeriodId } = decodeOfferId(offerId);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const key = CoverKeys.offer(schoolId, date, sectionId, classPeriodId);
    const offer = await this.dynamoDb.getItem<CoverOfferEntity>(client, context.tenantId, key, true);
    if (!offer || offer.entityType !== 'COVER_OFFER') throw notFound();
    if (action === 'release') return this.release(client, offer, offerId, context, version);
    if (action === 'remind') return this.remind(client, offer, offerId, context);
    if (action === 'assign') return this.assignOpen(offer, staffId!, context, version);
    return action === 'accept' ? this.accept(client, offer, offerId, context) : this.withdraw(client, offer, offerId, context);
  }

  private async accept(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    offer: CoverOfferEntity,
    offerId: string,
    context: RequestContext,
  ): Promise<CoverOfferResponseDto> {
    const me = await this.ownStaffId(context);
    // Not offered to the caller: they learn nothing about it.
    if (!me || !offer.offeredToIds.includes(me)) throw notFound();
    this.assertOpen(offer);
    if (offer.date < (await this.today(context))) {
      throw new ConflictException({ code: 'COVER_OFFER_EXPIRED', message: 'This offer was for an earlier day', offer: toCoverOfferDto(offer) });
    }
    const now = new Date().toISOString();
    const name = offer.offeredTo.find((o) => o.staffId === me)?.name ?? null;
    const table = this.dynamoDb.getTableName();
    const items: TransactItem[] = [
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: offer.entityKey },
          UpdateExpression: 'SET #status = :taken, substituteStaffId = :me, substituteName = :name, acceptedAt = :now, acceptedBy = :user, updatedAt = :now, updatedBy = :user, #version = #version + :one',
          // The race guard: only an open offer made to the caller can be taken.
          ConditionExpression: '#status = :open AND contains(offeredToIds, :me)',
          ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
          ExpressionAttributeValues: { ':taken': 'taken', ':open': 'open', ':me': me, ':name': name, ':now': now, ':user': context.userId, ':one': 1 },
        },
      },
      this.linkPut(offer, offerId, me, name, context, now),
    ];
    try {
      await this.audit.commit(client, context, items, [{
        schoolId: offer.schoolId,
        action: 'COVER_ACCEPTED',
        target: { type: 'cover_offer', id: offerId },
        before: { status: offer.status },
        after: { status: 'taken', substituteStaffId: me, date: offer.date, sectionId: offer.sectionId, classPeriodId: offer.classPeriodId },
      }]);
    } catch (error) {
      if (cancelledAt(error, 0)) {
        const latest = await this.dynamoDb.getItem<CoverOfferEntity>(client, context.tenantId, offer.entityKey, true);
        if (latest) this.assertOpen(latest);
        throw new ConflictException({ code: 'COVER_OFFER_TAKEN', message: 'Someone else has already taken this class', ...(latest && { offer: toCoverOfferDto(latest) }) });
      }
      if (cancelledAt(error, 1)) {
        throw new ConflictException({ code: 'COVER_STAFF_BUSY', message: 'You already cover another class in this period' });
      }
      throw error;
    }
    this.dataScope.invalidateScope(context.userId, offer.schoolId);
    this.logger.log(`cover offer: taken school=${offer.schoolId} date=${offer.date}`);
    return toCoverOfferDto({
      ...offer,
      status: 'taken',
      substituteStaffId: me,
      substituteName: name,
      acceptedAt: now,
      acceptedBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: offer.version + 1,
    });
  }

  private async withdraw(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    offer: CoverOfferEntity,
    offerId: string,
    context: RequestContext,
  ): Promise<CoverOfferResponseDto> {
    if (!(await this.isLeader(offer.schoolId, context))) throw leadersOnly();
    this.assertOpen(offer);
    const now = new Date().toISOString();
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDb.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: offer.entityKey },
          UpdateExpression: 'SET #status = :withdrawn, withdrawnAt = :now, withdrawnBy = :user, updatedAt = :now, updatedBy = :user, #version = #version + :one',
          ConditionExpression: '#status = :open',
          ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
          ExpressionAttributeValues: { ':withdrawn': 'withdrawn', ':open': 'open', ':now': now, ':user': context.userId, ':one': 1 },
        },
      }], [{
        schoolId: offer.schoolId,
        action: 'COVER_WITHDRAWN',
        target: { type: 'cover_offer', id: offerId },
        before: { status: offer.status },
        after: { status: 'withdrawn' },
      }]);
    } catch (error) {
      if (!conditionFailed(error)) throw error;
      const latest = await this.dynamoDb.getItem<CoverOfferEntity>(client, context.tenantId, offer.entityKey, true);
      if (latest) this.assertOpen(latest);
      throw new ConflictException({ code: 'COVER_OFFER_TAKEN', message: 'This class was taken before the offer could be withdrawn' });
    }
    this.logger.log(`cover offer: withdrawn school=${offer.schoolId} date=${offer.date}`);
    return toCoverOfferDto({ ...offer, status: 'withdrawn', withdrawnAt: now, withdrawnBy: context.userId, updatedAt: now, updatedBy: context.userId, version: offer.version + 1 });
  }

  /** Give an open offer to one teacher: the same checks and write as `assign` on the ask. */
  private async assignOpen(offer: CoverOfferEntity, staffId: string, context: RequestContext, version?: number): Promise<CoverOfferResponseDto> {
    if (!(await academicFlagOn('acadCoverAssign', context.tenantId))) throw assignDisabled();
    if (!(await this.isLeader(offer.schoolId, context))) throw leadersOnly();
    this.assertOpen(offer);
    if (version !== undefined && version !== offer.version) {
      throw new ConflictException({ code: 'COVER_OFFER_CHANGED', message: 'This cover changed since you opened it', offer: toCoverOfferDto(offer) });
    }
    return this.create({ schoolId: offer.schoolId, date: offer.date, sectionId: offer.sectionId, classPeriodId: offer.classPeriodId, staffIds: [staffId], assign: staffId }, context);
  }

  private async remind(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    offer: CoverOfferEntity,
    offerId: string,
    context: RequestContext,
  ): Promise<CoverOfferResponseDto> {
    if (!(await academicFlagOn('acadCoverAssign', context.tenantId))) throw assignDisabled();
    if (!(await this.isLeader(offer.schoolId, context))) throw leadersOnly();
    this.assertOpen(offer);
    if (offer.date < (await this.today(context))) {
      throw new ConflictException({ code: 'COVER_OFFER_EXPIRED', message: 'This offer was for an earlier day', offer: toCoverOfferDto(offer) });
    }
    const now = new Date();
    if (offer.remindedAt && now.getTime() - Date.parse(offer.remindedAt) < REMIND_EVERY_MS) {
      throw new ConflictException({ code: 'COVER_REMIND_TOO_SOON', message: 'They were asked again a few minutes ago', offer: toCoverOfferDto(offer) });
    }
    // Two taps at once share the key, so one message goes out.
    const sent = await this.tell(offer, 'cover.reminded', `${offerId.slice(-150)}:${offer.version}:${offer.remindedAt ?? 'first'}`, offer.offeredToIds, context);
    if (!sent) return { ...toCoverOfferDto(offer), teachersNotified: false };
    const at = now.toISOString();
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDb.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: offer.entityKey },
          UpdateExpression: 'SET remindedAt = :now, updatedAt = :now, updatedBy = :user',
          ConditionExpression: '#status = :open',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':open': 'open', ':now': at, ':user': context.userId },
        },
      }], [{
        schoolId: offer.schoolId,
        action: 'COVER_REMINDED',
        target: { type: 'cover_offer', id: offerId },
        after: { offeredTo: offer.offeredToIds },
      }]);
    } catch (error) {
      if (!conditionFailed(error)) throw error;
      const latest = await this.dynamoDb.getItem<CoverOfferEntity>(client, context.tenantId, offer.entityKey, true);
      if (latest) this.assertOpen(latest);
      throw new ConflictException({ code: 'COVER_OFFER_CHANGED', message: 'This cover changed since you opened it' });
    }
    return { ...toCoverOfferDto({ ...offer, remindedAt: at }), teachersNotified: true };
  }

  private async release(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    offer: CoverOfferEntity,
    offerId: string,
    context: RequestContext,
    version?: number,
  ): Promise<CoverOfferResponseDto> {
    const admin = context.role === 'TenantAdmin';
    if (!admin && !(offer.offeredBy === context.userId && (await this.isLeader(offer.schoolId, context)))) {
      throw new ForbiddenException({ code: 'COVER_RELEASE_NOT_ARRANGER', message: 'Only an admin or the leader who arranged this cover can cancel it.' });
    }
    if (offer.status === 'open') {
      throw new ConflictException({ code: 'COVER_OFFER_NOT_TAKEN', message: 'Nobody has accepted this offer; withdraw it instead', offer: toCoverOfferDto(offer) });
    }
    if (offer.status === 'withdrawn') this.assertOpen(offer);
    const changed = (current: CoverOfferEntity) => new ConflictException({ code: 'COVER_OFFER_CHANGED', message: 'This cover changed since you opened it', offer: toCoverOfferDto(current) });
    if (version !== undefined && version !== offer.version) throw changed(offer);
    if (await this.periodEnded(offer, context)) {
      throw new ConflictException({ code: 'COVER_PERIOD_ENDED', message: 'This period has ended, so the cover can no longer be cancelled', offer: toCoverOfferDto(offer) });
    }
    const substitute = offer.substituteStaffId!;
    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    try {
      await this.audit.commit(client, context, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: offer.entityKey },
            UpdateExpression: 'SET #status = :withdrawn, withdrawnAt = :now, withdrawnBy = :user, releasedAt = :now, releasedBy = :user, updatedAt = :now, updatedBy = :user, #version = #version + :one',
            ConditionExpression: '#status = :taken AND #version = :v',
            ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
            ExpressionAttributeValues: { ':withdrawn': 'withdrawn', ':taken': 'taken', ':v': offer.version, ':now': now, ':user': context.userId, ':one': 1 },
          },
        },
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: CoverKeys.link(offer.schoolId, offer.date, substitute, offer.classPeriodId) },
            UpdateExpression: 'SET releasedAt = :now, updatedAt = :now, updatedBy = :user',
            ConditionExpression: 'offerId = :offer',
            ExpressionAttributeValues: { ':offer': offerId, ':now': now, ':user': context.userId },
          },
        },
      ], [{
        schoolId: offer.schoolId,
        action: 'COVER_RELEASED',
        target: { type: 'cover_offer', id: offerId },
        before: { status: offer.status, substituteStaffId: substitute, acceptedAt: offer.acceptedAt, acceptedBy: offer.acceptedBy, offeredBy: offer.offeredBy },
        after: { status: 'withdrawn', releasedBy: context.userId, releasedAt: now },
      }]);
    } catch (error) {
      if (!conditionFailed(error)) throw error;
      const latest = await this.dynamoDb.getItem<CoverOfferEntity>(client, context.tenantId, offer.entityKey, true);
      throw changed(latest ?? offer);
    }
    if (offer.acceptedBy) this.dataScope.invalidateScope(offer.acceptedBy, offer.schoolId);
    this.logger.log(`cover offer: released school=${offer.schoolId} date=${offer.date}`);
    const substituteNotified = await this.tell(offer, 'cover.released', `${offerId.slice(-150)}:${offer.version}`, [substitute], context);
    return {
      ...toCoverOfferDto({ ...offer, status: 'withdrawn', withdrawnAt: now, withdrawnBy: context.userId, releasedAt: now, releasedBy: context.userId, updatedAt: now, updatedBy: context.userId, version: offer.version + 1 }),
      substituteNotified,
    };
  }

  /** Cover is for today; it can be cancelled until the period's end time in the tenant's timezone (to the end of the day without one). */
  private async periodEnded(offer: CoverOfferEntity, context: RequestContext): Promise<boolean> {
    const timeZone = await this.identityClient.getTenantTimezone(context);
    const today = localIsoDate(timeZone);
    if (offer.date !== today) return offer.date < today;
    if (!offer.endTime) return false;
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone ?? 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
    return time >= offer.endTime.slice(0, 5);
  }

  /** The change is made either way: a message that cannot be queued is reported, not thrown. */
  private async tell(
    offer: CoverOfferEntity,
    source: 'cover.asked' | 'cover.reminded' | 'cover.assigned' | 'cover.released',
    dedupeKey: string,
    staffIds: string[],
    context: RequestContext,
  ): Promise<boolean> {
    const what = `${offer.sectionName}${offer.periodName ? `, ${offer.periodName}` : ''}${offer.startTime ? ` at ${offer.startTime}` : ''} today`;
    const words = {
      'cover.asked': { title: 'Can you cover', pushTitle: 'Cover request', body: `Can you cover ${what}? Open Today to accept.` },
      'cover.reminded': { title: 'Still need cover', pushTitle: 'Cover request', body: `Can you still cover ${what}? Open Today to accept.` },
      'cover.assigned': { title: 'You are covering', pushTitle: 'Cover assigned', body: `You are covering ${what}.` },
      'cover.released': { title: 'Cover cancelled', pushTitle: 'Cover cancelled', body: `You are no longer covering ${what}.` },
    } as const;
    const { title, pushTitle, body } = words[source];
    try {
      const sent = await this.messages.send(context, {
        schoolId: offer.schoolId,
        source,
        dedupeKey,
        category: 'notice',
        recipients: staffIds.map((id) => `staff:${id}`),
        title: `${title}: ${offer.sectionName}`.slice(0, 120),
        pushTitle,
        body: body.slice(0, 1000),
        channels: ['in_app', 'push'],
      });
      return sent.status === 'queued' || sent.status === 'duplicate';
    } catch (error) {
      this.logger.warn(`cover offer: teacher not told (${source}) school=${offer.schoolId}: ${(error as Error)?.message}`);
      return false;
    }
  }

  private assertOpen(offer: CoverOfferEntity): void {
    if (offer.status === 'taken') {
      throw new ConflictException({ code: 'COVER_OFFER_TAKEN', message: 'Someone else has already taken this class', offer: toCoverOfferDto(offer) });
    }
    if (offer.status === 'withdrawn') {
      throw new ConflictException({ code: 'COVER_OFFER_WITHDRAWN', message: 'This offer was withdrawn', offer: toCoverOfferDto(offer) });
    }
  }

  /**
   * The period to cover and who is free in it: the day's whole-school
   * timetable (accepted cover included), approved leave, staff attendance and
   * the school's active teachers. Leave or staff that cannot be read is a 503:
   * a guess could offer the class to someone on leave.
   */
  private async freeDay(schoolId: string, date: string, sectionId: string, classPeriodId: string, context: RequestContext): Promise<FreeDay> {
    const [periods, leave, signIn, teachers] = await Promise.all([
      this.schoolDay(schoolId, date, context),
      this.identityClient.listApprovedLeave(schoolId, { from: date, to: date }, context).then(
        (r) => (r.truncated ? undefined : r.rows),
        (error) => { this.logger.warn(`cover: leave unavailable (${(error as Error)?.message})`); return undefined; },
      ),
      this.identityClient.getStaffAttendanceDay(schoolId, date, context).then(
        (r) => signInOf(r),
        (error) => { this.logger.warn(`cover: staff attendance unavailable (${(error as Error)?.message})`); return signInOf(undefined); },
      ),
      this.teachers(schoolId, context).catch((error) => { this.logger.warn(`cover: staff unavailable (${(error as Error)?.message})`); return undefined; }),
    ]);
    if (!leave || !teachers) {
      throw new ServiceUnavailableException({ code: 'COVER_SOURCES_UNAVAILABLE', message: 'Leave or the staff list could not be read; try again' });
    }
    const period = periods.find((p) => p.sectionId === sectionId && p.classPeriodId === classPeriodId);
    if (!period) {
      throw new NotFoundException({ code: 'COVER_PERIOD_NOT_FOUND', message: 'This classroom does not meet in that period on that day' });
    }
    return { date, period, periods, teachers, signIn, free: freeForCover({ date, target: period, periods, leave: leave as LeaveCoverRow[], signIn, teachers }) };
  }

  /** Every period of the school's day, as the timetable read gives it. */
  private async schoolDay(schoolId: string, date: string, context: RequestContext): Promise<TimetablePeriodDto[]> {
    const periods: TimetablePeriodDto[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.timetable.timetable({ schoolId, view: 'timetable', date, scope: 'school', limit: TIMETABLE_PAGE_MAX, ...(cursor && { cursor }) }, context);
      if (page.coverUnavailable) {
        throw new ServiceUnavailableException({ code: 'COVER_SOURCES_UNAVAILABLE', message: 'Leave could not be read; try again' });
      }
      periods.push(...page.periods);
      cursor = page.nextCursor;
    } while (cursor);
    return periods;
  }

  /** The school's active teachers and substitutes, by id, with names. */
  private async teachers(schoolId: string, context: RequestContext): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    let cursor: string | undefined;
    for (let page = 0; page < STAFF_PAGES; page++) {
      const res = await this.identityClient.getSchoolStaff(schoolId, context, { employmentStatus: 'active', limit: STAFF_PAGE, ...(cursor && { cursor }) });
      for (const s of res.items ?? []) {
        const role = s.schoolAssignments?.find((a) => a.schoolId === schoolId)?.role ?? s.role;
        if (!COVER_STAFF_ROLES.has(role) || (s.employmentStatus && s.employmentStatus !== 'active')) continue;
        out.set(s.staffId, [s.firstName, s.lastSurname].filter(Boolean).join(' ').trim() || null);
      }
      cursor = res.hasMore ? res.lastEvaluatedKey : undefined;
      if (!cursor) return out;
    }
    throw new Error('staff list longer than the read budget');
  }

  /** `scheduling:edit` at the school: tenant admin, principal, vice principal. */
  private async isLeader(schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    return (asked(await this.identityClient.checkPermission(context.userId, 'scheduling', 'edit', schoolId, context))).allowed;
  }

  private async ownStaffId(context: RequestContext): Promise<string | undefined> {
    const own = await this.identityClient.getOwnStaffId(context.userId, context);
    if (own.failed) throw new ServiceUnavailableException({ code: 'COVER_SOURCES_UNAVAILABLE', message: 'Your staff record could not be read; try again' });
    return own.staffId;
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadCoverOffers', context.tenantId))) throw disabled();
  }
}

/** The class's teacher that day, whether they signed in (null when not checked), and the period attendance was last taken in. */
function periodExtras({ period, periods, signIn, teachers }: FreeDay) {
  const staffId = period.staff.find((m) => m.role === 'primary')?.staffId;
  const taken = periods
    .filter((p) => p.sectionId === period.sectionId && p.attendanceTaken)
    .sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''));
  return {
    teacher: staffId ? { staffId, name: teachers.get(staffId) ?? null } : null,
    teacherSignedIn: staffId && signIn.source === 'read' ? SIGNED_IN.has(signIn.status.get(staffId) ?? '') : null,
    attendanceTakenIn: taken.at(-1)?.periodName ?? null,
  };
}

/** When the person's free run ends: the start of their next class or cover, else the end of the day's last period. */
function freeUntil({ period, periods }: FreeDay, staffId: string): string | null {
  const from = period.endTime ?? period.startTime;
  if (!from) return null;
  const theirs = periods.filter((p) => p.cover ? p.cover.substituteStaffId === staffId : p.staff.some((m) => m.staffId === staffId));
  const next = theirs.map((p) => p.startTime).filter((t): t is string => !!t && t >= from).sort()[0];
  return next ?? periods.map((p) => p.endTime).filter((t): t is string => !!t).sort().at(-1) ?? null;
}

function periodOf(p: TimetablePeriodDto) {
  return { sectionId: p.sectionId, sectionName: p.sectionName, classPeriodId: p.classPeriodId, periodName: p.periodName, startTime: p.startTime, endTime: p.endTime };
}
