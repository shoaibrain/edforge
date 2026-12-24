/**
 * #2392 — one day's cover of a class period.
 *
 * - COVER_OFFER: the period offered to one or more teachers. One per school,
 *   date, classroom and period (a deterministic key), so two offers for the
 *   same period cannot both be accepted. `open` → `taken` (first accept) or
 *   `withdrawn` (the offerer, before anyone accepts); a withdrawn offer can be
 *   offered again.
 * - COVER_LINK: the substitute's dated staff-section link, valid for `date`
 *   only. Keyed by teacher and period, so a teacher cannot hold two classes in
 *   the same period. The classroom's own `staff[]` is never changed.
 *
 * Both live on the main table under the tenant partition; the day's rows are
 * read by key prefix, so no index is added.
 */
import { BadRequestException } from '@nestjs/common';
import type { CoverOfferResponseDto, CoverOfferStatus } from '@aibrains/shared-types';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { BaseEntity } from '../common/entities/base.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';

export interface CoverOfferEntity extends BaseEntity {
  entityType: 'COVER_OFFER';
  schoolId: string;
  date: string;
  sectionId: string;
  sectionName: string;
  classPeriodId: string;
  periodName: string | null;
  startTime: string | null;
  endTime: string | null;
  absentStaffId: string | null;
  /** The offered teachers' ids, for the accept condition (`contains`). */
  offeredToIds: string[];
  offeredTo: Array<{ staffId: string; name: string | null }>;
  status: CoverOfferStatus;
  substituteStaffId?: string;
  substituteName?: string | null;
  acceptedAt?: string;
  acceptedBy?: string;
  offeredBy: string;
  offeredAt: string;
  withdrawnAt?: string;
  withdrawnBy?: string;
}

export interface CoverLinkEntity extends BaseEntity {
  entityType: 'COVER_LINK';
  schoolId: string;
  date: string;
  staffId: string;
  staffName: string | null;
  sectionId: string;
  classPeriodId: string;
  offerId: string;
  absentStaffId: string | null;
}

/** What the timetable needs of a cover link. */
export type CoverLinkRow = Pick<CoverLinkEntity, 'staffId' | 'staffName' | 'sectionId' | 'classPeriodId' | 'absentStaffId'>;

export const CoverKeys = {
  offerPrefix: (schoolId: string, date: string) => `COVER_OFFER#${schoolId}#${date}#`,
  offer: (schoolId: string, date: string, sectionId: string, classPeriodId: string) =>
    `COVER_OFFER#${schoolId}#${date}#${sectionId}#${classPeriodId}`,
  /** The day's links, or one teacher's that day. */
  linkPrefix: (schoolId: string, date: string, staffId?: string) => `COVER_LINK#${schoolId}#${date}#${staffId ? `${staffId}#` : ''}`,
  link: (schoolId: string, date: string, staffId: string, classPeriodId: string) =>
    `COVER_LINK#${schoolId}#${date}#${staffId}#${classPeriodId}`,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The public id of an offer: its date, classroom and period, URL-safe. */
export function encodeOfferId(date: string, sectionId: string, classPeriodId: string): string {
  return Buffer.from(`${date}#${sectionId}#${classPeriodId}`, 'utf8').toString('base64url');
}

export function decodeOfferId(offerId: string): { date: string; sectionId: string; classPeriodId: string } {
  const parts = /^[A-Za-z0-9_-]{1,300}$/.test(offerId) ? Buffer.from(offerId, 'base64url').toString('utf8').split('#') : [];
  const [date, sectionId, classPeriodId] = parts;
  if (parts.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !UUID.test(sectionId) || !classPeriodId) {
    throw new BadRequestException({ code: 'INVALID_COVER_OFFER_ID', message: 'Invalid cover offer id', meta: { fields: ['offerId'] } });
  }
  return { date, sectionId, classPeriodId };
}

export function toCoverOfferDto(o: CoverOfferEntity): CoverOfferResponseDto {
  return {
    offerId: encodeOfferId(o.date, o.sectionId, o.classPeriodId),
    schoolId: o.schoolId,
    date: o.date,
    sectionId: o.sectionId,
    sectionName: o.sectionName,
    classPeriodId: o.classPeriodId,
    periodName: o.periodName,
    startTime: o.startTime,
    endTime: o.endTime,
    absentStaffId: o.absentStaffId,
    offeredTo: o.offeredTo,
    status: o.status,
    substitute: o.status === 'taken' && o.substituteStaffId && o.acceptedAt
      ? { staffId: o.substituteStaffId, name: o.substituteName ?? null, acceptedAt: o.acceptedAt }
      : null,
    offeredAt: o.offeredAt,
    withdrawnAt: o.withdrawnAt ?? null,
    version: o.version,
  };
}

/** #2392 — the date's cover links at the school (or one teacher's), every page. */
export async function readCoverLinks(
  dynamo: DynamoDBClientService,
  client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
  tenantId: string,
  schoolId: string,
  date: string,
  staffId?: string,
): Promise<CoverLinkRow[]> {
  const rows = await queryEveryPage<CoverLinkRow & { entityType?: string }>(async (startKey, pageSize) => {
    const r = await dynamo.query<CoverLinkRow & { entityType?: string }>(
      client, tenantId, CoverKeys.linkPrefix(schoolId, date, staffId), undefined, undefined, undefined, pageSize, startKey,
    );
    return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
  });
  return rows.filter((r) => r.entityType === 'COVER_LINK');
}

