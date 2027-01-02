/**
 * #1938 — a school's public inquiry link: families send an inquiry without
 * signing in, and it lands in the school's list with source `website`.
 *
 * The token is 32 random bytes (base64url, 43 characters) shown once; only its
 * SHA-256 is stored, in a global lookup partition (`INQLINK` / `TOKEN#{hash}`)
 * read and written with the function's own role, because the public request
 * carries no JWT. One row per school in the tenant partition
 * (`INQUIRY_LINK#{schoolId}`) says which hash is live, so rotating or revoking
 * retires the old address.
 *
 * Every refusal (malformed, unknown or revoked token, flag off for that tenant,
 * a school that is archived, gone or in a deprovisioned tenant)
 * is the same `null`, which the controller answers as a bare 404. Submissions
 * are counted per link, per school and per caller (an HMAC of the source IP keyed by the
 * link hash, so the stored key reveals no address) in hourly rows that expire.
 * A filled hidden field or a form sent within 3 seconds of opening is accepted
 * without being stored. Logs carry ids only.
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'crypto';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey } from '@app/common-utils';
import {
  INQUIRY_OPEN_STAGES,
  resolveArchetypeDefaults,
  type InquiryPublicLinkCreatedDto,
  type InquiryPublicLinkStatusDto,
  type PublicInquiryFormDto,
  type PublicInquirySubmitDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { schoolToday } from '../issued-documents/issued-documents.service';
import { InquiryKeys, likelyDuplicates, normalisePhone } from './inquiry-rules';
import { followUpDueAt, inquiryFollowUpItem } from './inquiry-follow-up';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import type { Inquiry, InquiryActivity } from './inquiries.service';

export const INQLINK_PARTITION = 'INQLINK';
export const INQLINK_RATE_PARTITION = 'INQLINK_RATE';
export const PUBLIC_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** The actor recorded on rows the public form writes. */
export const PUBLIC_FORM_ACTOR = 'public-inquiry-link';
export const PUBLIC_LIMITS = { perCallerPerHour: 5, perLinkPerHour: 60, perSchoolPerHour: 120, minFillMs: 3000 };
const RETIRED_SCHOOL_STATUSES = new Set(['archived', 'closed', 'inactive']);
const PAGE = 500;

export interface InquiryLinkTokenRow {
  tenantId: typeof INQLINK_PARTITION;
  entityKey: string;
  entityType: 'INQUIRY_LINK_TOKEN';
  linkTenantId: string;
  schoolId: string;
  schoolName: string;
  grades: string[];
  createdAt: string;
  revokedAt?: string;
}

export interface InquiryLinkRow {
  tenantId: string;
  entityKey: string;
  entityType: 'INQUIRY_LINK';
  schoolId: string;
  tokenHash: string;
  grades: string[];
  createdAt: string;
  createdBy: string;
  lastRotatedAt?: string;
  revokedAt?: string;
}

export interface IdentityRow {
  status?: string;
  archivedAt?: string;
  phone?: string;
  address?: { street1?: string; street2?: string; city?: string; state?: string; zipCode?: string; municipality?: string; wardNumber?: string; district?: string };
  branding?: { addressLines?: string[]; phone?: string; colorPalette?: { primary?: string } };
  archetype?: string;
  regional?: { defaultTimezone?: string; defaultCalendarSystem?: 'gregorian' | 'bikram_sambat' };
}
/** One GetItem on the identity table (the function role already holds it); undefined when the row is missing. */
export type IdentityRead = (tenantId: string, entityKey: string) => Promise<IdentityRow | undefined>;

function defaultIdentityRead(): IdentityRead {
  let doc: DynamoDBDocumentClient | undefined;
  return async (tenantId, entityKey) => {
    doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 2 }));
    const out = await doc.send(new GetCommand({
      TableName: process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      Key: { tenantId, entityKey },
      ProjectionExpression: '#s, archivedAt, archetype, regional, #p, #a, branding',
      ExpressionAttributeNames: { '#s': 'status', '#p': 'phone', '#a': 'address' },
    }));
    return out.Item as IdentityRow | undefined;
  };
}

export type PublicSubmitOutcome = 'not-found' | 'limited' | 'bad-phone' | 'accepted';

export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
const tokenKey = (hash: string) => `TOKEN#${hash}`;
const linkKey = (schoolId: string) => `INQUIRY_LINK#${schoolId}`;
const hourBucket = (now: Date) => now.toISOString().slice(0, 13);

/** The school's head for the form: what its letterhead says, or else the school record. */
function formHead(school: IdentityRow): Omit<PublicInquiryFormDto, 'schoolName' | 'grades' | 'calendarSystem'> {
  const a = school.address;
  const addressLines = school.branding?.addressLines?.length
    ? school.branding.addressLines
    : [a?.street1, a?.street2, [a?.municipality ?? a?.city, a?.wardNumber].filter(Boolean).join(' '), a?.district ?? a?.state].filter((line): line is string => !!line);
  const phone = school.branding?.phone || school.phone;
  const color = school.branding?.colorPalette?.primary;
  return {
    ...(addressLines.length && { addressLines }),
    ...(phone && { phone }),
    ...(color && { color }),
  };
}

@Injectable()
export class InquiryPublicLinkService {
  private readonly logger = new Logger(InquiryPublicLinkService.name);
  /** Replaceable in tests. */
  identityRead: IdentityRead = defaultIdentityRead();

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async status(schoolId: string, context: RequestContext): Promise<InquiryPublicLinkStatusDto> {
    const client = await this.open(schoolId, context);
    const row = await this.dynamoDb.getItem<InquiryLinkRow>(client, context.tenantId, linkKey(schoolId), true);
    if (!row || row.revokedAt) return { active: false };
    return { active: true, createdAt: row.createdAt, ...(row.lastRotatedAt && { lastRotatedAt: row.lastRotatedAt }), grades: row.grades };
  }

  /** Makes the school's link, or rotates it: the old address stops working. The token is returned only here. */
  async createOrRotate(schoolId: string, context: RequestContext): Promise<InquiryPublicLinkCreatedDto> {
    const client = await this.open(schoolId, context);
    const school = await this.identityClient.getSchool(schoolId, context).catch(() => null);
    if (!school || RETIRED_SCHOOL_STATUSES.has(String((school as { status?: string }).status))) {
      throw new NotFoundException({ code: 'SCHOOL_NOT_FOUND', message: 'That school does not exist or is archived', meta: { schoolId } });
    }
    const grades = [...(school.enabledGradeLevels ?? [])].slice(0, 40);
    const existing = await this.dynamoDb.getItem<InquiryLinkRow>(client, context.tenantId, linkKey(schoolId), true);
    const now = new Date().toISOString();
    const system = this.dynamoDb.getSystemClient();
    const rotating = !!existing && !existing.revokedAt;
    if (rotating) await this.retire(existing.tokenHash, now);

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const tokenRow: InquiryLinkTokenRow = {
      tenantId: INQLINK_PARTITION, entityKey: tokenKey(tokenHash), entityType: 'INQUIRY_LINK_TOKEN',
      linkTenantId: context.tenantId, schoolId, schoolName: String(school.name ?? '').slice(0, 200), grades, createdAt: now,
    };
    await this.dynamoDb.putItem(system, tokenRow, 'attribute_not_exists(entityKey)');
    const row: InquiryLinkRow = {
      tenantId: context.tenantId, entityKey: linkKey(schoolId), entityType: 'INQUIRY_LINK', schoolId, tokenHash, grades,
      createdAt: rotating ? existing.createdAt : now, createdBy: context.userId, ...(rotating && { lastRotatedAt: now }),
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row } }], [{
      schoolId, action: rotating ? 'INQUIRY_LINK_ROTATED' : 'INQUIRY_LINK_CREATED', target: { type: 'InquiryLink', id: schoolId }, after: { grades: grades.length },
    }]);
    this.logger.log(`inquiry link ${rotating ? 'rotated' : 'created'}: schoolId=${schoolId}`);
    return { token, path: `/public-inquiries/${token}`, grades };
  }

  async revoke(schoolId: string, context: RequestContext): Promise<void> {
    const client = await this.open(schoolId, context);
    const existing = await this.dynamoDb.getItem<InquiryLinkRow>(client, context.tenantId, linkKey(schoolId), true);
    if (!existing || existing.revokedAt) return;
    const now = new Date().toISOString();
    await this.retire(existing.tokenHash, now);
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: { ...existing, revokedAt: now } } }], [{
      schoolId, action: 'INQUIRY_LINK_REVOKED', target: { type: 'InquiryLink', id: schoolId },
    }]);
    this.logger.log(`inquiry link revoked: schoolId=${schoolId}`);
  }

  /** The form's school name and grades, or `null` for anything that must read as not found. */
  async form(token: string): Promise<PublicInquiryFormDto | null> {
    const link = await this.resolve(token);
    if (!link) return null;
    // The calendar is the workspace's setting; a school does not keep its own.
    const settings = await this.identityRead(link.linkTenantId, 'SETTINGS#WORKSPACE').catch(() => undefined);
    const calendarSystem = settings?.regional?.defaultCalendarSystem;
    return { schoolName: link.schoolName, grades: link.grades, ...formHead(link.school), ...(calendarSystem && { calendarSystem }) };
  }

  /**
   * Records the family's inquiry. A likely duplicate of an open inquiry (same
   * phone, same child's given name) adds a dated note to that one instead.
   */
  async submit(token: string, body: PublicInquirySubmitDto, sourceIp: string, now: Date = new Date()): Promise<PublicSubmitOutcome> {
    const link = await this.resolve(token);
    if (!link) return 'not-found';
    const tokenHash = hashToken(token);
    if (!(await this.withinLimits(tokenHash, link.linkTenantId, link.schoolId, sourceIp, now))) return 'limited';
    if (body.website || (body.elapsedMs !== undefined && body.elapsedMs < PUBLIC_LIMITS.minFillMs)) {
      this.logger.warn(`public inquiry dropped as automated: schoolId=${link.schoolId}`);
      return 'accepted';
    }
    let phone: string;
    try {
      phone = normalisePhone(body.guardian.phone);
    } catch {
      return 'bad-phone';
    }
    const { linkTenantId: tenantId, schoolId } = link;
    const context: RequestContext = { tenantId, userId: PUBLIC_FORM_ACTOR, email: '', role: 'Public', jwtToken: '' };
    const system = this.dynamoDb.getSystemClient();
    const table = this.dynamoDb.getTableName();
    const at = now.toISOString();
    const { today, timeZone } = await this.schoolDay(tenantId, now);
    const open = await this.openInquiries(tenantId, schoolId);
    const [match] = likelyDuplicates(open.map((i) => ({ inquiryId: i.inquiryId, stage: i.stage, childGivenName: i.child.givenName, guardianPhone: i.guardian.phone })), body.child.givenName, phone);
    const note = `Sent through the school's inquiry form${body.note ? `: ${body.note}` : ''}`.slice(0, 1000);

    if (match) {
      const activity = this.activityRow(tenantId, schoolId, match.inquiryId, note, today, at);
      await this.audit.commit(system, context, [
        { Put: { TableName: table, Item: activity, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Update: { TableName: table, Key: { tenantId, entityKey: InquiryKeys.inquiry(schoolId, match.inquiryId) }, UpdateExpression: 'SET activityCount = activityCount + :one, lastActivityOn = :today, updatedAt = :at, updatedBy = :by', ConditionExpression: 'attribute_exists(entityKey)', ExpressionAttributeValues: { ':one': 1, ':today': today, ':at': at, ':by': PUBLIC_FORM_ACTOR } } },
      ], [{ schoolId, action: 'INQUIRY_ACTIVITY_ADDED', target: { type: 'Inquiry', id: match.inquiryId }, after: { kind: 'message', source: 'website' } }]);
      this.logger.log(`public inquiry joined an open one: schoolId=${schoolId} inquiryId=${match.inquiryId}`);
      return 'accepted';
    }

    const inquiryId = randomUUID();
    const inquiry: Inquiry = {
      tenantId, entityKey: InquiryKeys.inquiry(schoolId, inquiryId), entityType: 'INQUIRY', schoolId, inquiryId,
      child: { givenName: body.child.givenName, familyName: body.child.familyName, ...(body.child.dateOfBirth && { dateOfBirth: body.child.dateOfBirth }) },
      gradeSought: body.gradeSought,
      guardian: { name: body.guardian.name, phone, ...(body.guardian.email && { email: body.guardian.email }), ...(body.guardian.relation && { relation: body.guardian.relation }) },
      source: 'website', stage: 'inquiry', nextFollowUpOn: today, lastActivityOn: today, activityCount: 1,
      createdAt: at, createdBy: PUBLIC_FORM_ACTOR, updatedAt: at, updatedBy: PUBLIC_FORM_ACTOR, version: 1,
    };
    const reminder = (await academicFlagOn('acadInquiryReminders', context.tenantId))
      ? [new AcademicsOutbox(this.dynamoDb).transactPut(inquiryFollowUpItem(tenantId, { schoolId, inquiryId, followUpOn: today, dueAt: followUpDueAt(today, timeZone) }, now))]
      : [];
    await this.audit.commit(system, context, [
      { Put: { TableName: table, Item: inquiry, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      { Put: { TableName: table, Item: this.activityRow(tenantId, schoolId, inquiryId, note, today, at), ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ...reminder,
    ], [{ schoolId, action: 'INQUIRY_CREATED', target: { type: 'Inquiry', id: inquiryId }, after: { stage: 'inquiry', source: 'website', gradeSought: inquiry.gradeSought } }]);
    this.logger.log(`public inquiry created: schoolId=${schoolId} inquiryId=${inquiryId}`);
    return 'accepted';
  }

  private async schoolDay(tenantId: string, now: Date): Promise<{ today: string; timeZone: string | undefined }> {
    const [settings, meta] = await Promise.all([
      this.identityRead(tenantId, 'SETTINGS#WORKSPACE').catch(() => undefined),
      this.identityRead(tenantId, 'METADATA').catch(() => undefined),
    ]);
    let tz = settings?.regional?.defaultTimezone;
    if (!tz && meta?.archetype) {
      tz = resolveArchetypeDefaults(meta.archetype).defaultTimezone;
    }
    return { today: schoolToday(tz, now), timeZone: tz };
  }

  private async resolve(token: string): Promise<(InquiryLinkTokenRow & { school: IdentityRow }) | null> {
    if (!PUBLIC_TOKEN.test(token)) return null;
    const row = await this.dynamoDb.getItem<InquiryLinkTokenRow>(this.dynamoDb.getSystemClient(), INQLINK_PARTITION, tokenKey(hashToken(token)));
    if (!row || row.revokedAt || !row.linkTenantId || !row.schoolId) return null;
    // The verified tenant here is the one our own token row names; the request carries none.
    const tenant = { tenantId: row.linkTenantId };
    if (!(await academicFlagOn('acadInquiries', tenant.tenantId)) || !(await academicFlagOn('acadInquiryPublicLink', tenant.tenantId))) return null;
    const school = await this.openSchool(tenant.tenantId, row.schoolId);
    return school ? { ...row, school } : null;
  }

  /**
   * The school must still exist and not be retired, and its tenant must still
   * have a METADATA row: a deprovisioned tenant has neither. A failed read
   * refuses (the controller answers 503), so a family never writes into a school
   * that may be closed.
   */
  private async openSchool(tenantId: string, schoolId: string): Promise<IdentityRow | null> {
    const [school, tenant] = await Promise.all([this.identityRead(tenantId, `SCHOOL#${schoolId}`), this.identityRead(tenantId, 'METADATA')]);
    if (!school || !tenant) return null;
    return !RETIRED_SCHOOL_STATUSES.has(String(school.status)) && !school.archivedAt ? school : null;
  }

  /** One count per link, per school (a rotated link does not reset it) and per caller per hour; the rows expire a day later. */
  private async withinLimits(tokenHash: string, tenantId: string, schoolId: string, sourceIp: string, now: Date): Promise<boolean> {
    const bucket = hourBucket(now);
    const ttl = Math.floor(now.getTime() / 1000) + 86_400;
    const system = this.dynamoDb.getSystemClient();
    const caller = createHmac('sha256', tokenHash).update(sourceIp || 'unknown').digest('hex').slice(0, 32);
    const [perLink, perSchool, perCaller] = await Promise.all([
      this.dynamoDb.atomicIncrement(system, INQLINK_RATE_PARTITION, `LINK#${tokenHash}#${bucket}`, 1, { ttl }),
      this.dynamoDb.atomicIncrement(system, INQLINK_RATE_PARTITION, `SCHOOL#${tenantId}#${schoolId}#${bucket}`, 1, { ttl }),
      this.dynamoDb.atomicIncrement(system, INQLINK_RATE_PARTITION, `CALLER#${caller}#${bucket}`, 1, { ttl }),
    ]);
    return perLink <= PUBLIC_LIMITS.perLinkPerHour && perSchool <= PUBLIC_LIMITS.perSchoolPerHour && perCaller <= PUBLIC_LIMITS.perCallerPerHour;
  }

  private async retire(tokenHash: string, now: string): Promise<void> {
    await this.dynamoDb.updateItem(this.dynamoDb.getSystemClient(), INQLINK_PARTITION, tokenKey(tokenHash), 'SET revokedAt = :now', { ':now': now });
  }

  private async openInquiries(tenantId: string, schoolId: string): Promise<Inquiry[]> {
    const out: Inquiry[] = [];
    let startKey: ReturnType<typeof decodeKey>;
    for (let page = 0; page < 20; page += 1) {
      const r = await this.dynamoDb.query<Inquiry>(this.dynamoDb.getSystemClient(), tenantId, InquiryKeys.inquiryPrefix(schoolId), undefined, undefined, undefined, PAGE, startKey);
      out.push(...r.items.filter((i) => i.entityType === 'INQUIRY' && INQUIRY_OPEN_STAGES.includes(i.stage)));
      startKey = decodeKey(r.lastEvaluatedKey);
      if (!startKey) break;
    }
    return out;
  }

  private activityRow(tenantId: string, schoolId: string, inquiryId: string, note: string, occurredOn: string, at: string): InquiryActivity {
    const activityId = randomUUID();
    return {
      tenantId, entityKey: InquiryKeys.activity(schoolId, inquiryId, at, activityId), entityType: 'INQUIRY_ACTIVITY',
      schoolId, inquiryId, activityId, kind: 'message', note, occurredOn, createdAt: at, createdBy: PUBLIC_FORM_ACTOR,
    };
  }

  /** Both flags on, and the caller sees the whole school (link management is the front office's). */
  private async open(schoolId: string, context: RequestContext) {
    if (!(await academicFlagOn('acadInquiries', context.tenantId)) || !(await academicFlagOn('acadInquiryPublicLink', context.tenantId))) {
      throw new ConflictException({ code: 'INQUIRY_PUBLIC_LINK_DISABLED', message: 'The public inquiry link is not turned on for this tenant', meta: { flag: 'acadInquiryPublicLink' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new NotFoundException({ code: 'INQUIRY_SCHOOL_ONLY', message: 'Inquiries are kept by school-wide staff', meta: { schoolId } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }
}
