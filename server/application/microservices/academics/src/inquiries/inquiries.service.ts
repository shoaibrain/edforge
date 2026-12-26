import { BadRequestException, ConflictException, UnprocessableEntityException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, encodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { AdmissionsService } from '../students/admissions.service';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { followUpDueAt, inquiryFollowUpItem } from './inquiry-follow-up';
import { InquiryKeys, failedAt, likelyDuplicates, normalisePhone, stageChangeProblem } from './inquiry-rules';
import {
  admissionSchema,
  INQUIRY_OPEN_STAGES,
  INQUIRY_SOURCES,
  INQUIRY_STAGES,
  type AddInquiryActivityDto,
  type AdmissionDto,
  type AdmitFromLeadDto,
  type AdmissionResponseDto,
  type AdmitInquiryDto,
  type CreateInquiryDto,
  type InquiryListQueryDto,
  type InquiryLostReasonCode,
  type InquirySource,
  type InquiryStage,
  type UpdateInquiryDto,
} from '@aibrains/shared-types';

export interface Inquiry {
  tenantId: string;
  entityKey: string;
  entityType: 'INQUIRY';
  schoolId: string;
  inquiryId: string;
  child: { givenName: string; familyName: string; dateOfBirth?: string; gender?: string };
  gradeSought: string;
  academicYearId?: string;
  guardian: { name: string; phone: string; email?: string; relation?: string };
  source: string;
  stage: InquiryStage;
  lostReasonCode?: InquiryLostReasonCode;
  lostReason?: string;
  nextFollowUpOn?: string;
  assignedStaffId?: string;
  lastActivityOn?: string;
  activityCount: number;
  admittedStudentId?: string;
  admittedEnrollmentId?: string;
  admittedAt?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
}

export interface InquiryActivity {
  tenantId: string;
  entityKey: string;
  entityType: 'INQUIRY_ACTIVITY';
  schoolId: string;
  inquiryId: string;
  activityId: string;
  kind: string;
  note: string;
  occurredOn: string;
  createdAt: string;
  createdBy: string;
  createdByName?: string;
}

export interface InquirySummary {
  /** The school-local day the oldest inquiry still open was recorded; absent when none is open. */
  oldestOpenCreatedOn?: string;
  total: number;
  byStage: Record<string, number>;
  bySource: Record<string, number>;
  followUpsDue: number;
  /** Admitted out of every inquiry that reached an end (admitted or lost); null before any did. */
  conversionRate: number | null;
}

const PAGE = 500;
const LIST_PAGE = 50;

const SOURCE_WORDS: Record<InquirySource, string> = {
  walk_in: 'walk-in', phone: 'phone', referral: 'referral', social: 'social media', website: 'website', event: 'event', other: 'other',
};

const RELATIONS: Record<string, string> = {
  mother: 'mother', mom: 'mother', mum: 'mother', father: 'father', dad: 'father', guardian: 'guardian',
  grandparent: 'grandparent', grandmother: 'grandparent', grandfather: 'grandparent', sibling: 'sibling', brother: 'sibling', sister: 'sibling',
  aunt: 'aunt', uncle: 'uncle', 'local guardian': 'local_guardian', 'elder brother': 'elder_sibling', 'elder sister': 'elder_sibling',
};

/** The inquiry holds one name; the last word is taken as the family name, and a single word takes the child's. */
function guardianFromLead(lead: Inquiry) {
  const words = lead.guardian.name.trim().split(/\s+/);
  const lastName = words.length > 1 ? words.pop()! : lead.child.familyName;
  const relation = lead.guardian.relation?.trim().toLowerCase();
  return {
    relationship: relation ? RELATIONS[relation] ?? 'other' : 'guardian',
    firstName: words.join(' ').slice(0, 50),
    lastName: lastName.slice(0, 50),
    phone: lead.guardian.phone.slice(0, 20),
    ...(lead.guardian.email ? { email: lead.guardian.email } : {}),
    isPrimary: true,
    // An inquiry can come from the public website, so nobody has checked who
    // this is yet: the office confirms pickup during admission.
    canPickup: false,
  };
}

/**
 * #1938 (C7, slice 1) — a school's admissions inquiries: the lead, its stage
 * (inquiry, visit, test, offer, then admitted or lost), the next follow-up
 * date, a dated activity log, and admission of the lead through the one-call
 * admission (#1259) keyed by the inquiry id, so a retry admits once. Only
 * school-wide staff see inquiries. Everything is refused until
 * `acadInquiries` is on. Audit rows carry stages and ids, never the child's
 * or guardian's details.
 */
@Injectable()
export class InquiriesService {
  private readonly logger = new Logger(InquiriesService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
    private readonly admissions: AdmissionsService,
  ) {}

  async list(query: InquiryListQueryDto, context: RequestContext): Promise<{ items: Inquiry[]; hasMore?: boolean; lastEvaluatedKey?: string }> {
    const client = await this.open(query.schoolId, context);
    const today = query.due ? await this.today(context) : undefined;
    const items = (await this.every<Inquiry>(client, context, InquiryKeys.inquiryPrefix(query.schoolId)))
      .filter((i) => !query.stage || i.stage === query.stage)
      .filter((i) => !query.source || i.source === query.source)
      .filter((i) => !query.assignedStaffId || i.assignedStaffId === query.assignedStaffId)
      .filter((i) => !today || (INQUIRY_OPEN_STAGES.includes(i.stage) && !!i.nextFollowUpOn && i.nextFollowUpOn <= today));
    // The due list runs oldest follow-up first; the whole list newest first. The id breaks ties.
    const position = (i: Inquiry) => ({ ...(today && { d: i.nextFollowUpOn ?? '' }), c: i.createdAt, id: i.inquiryId });
    const order = (a: Record<string, string>, b: Record<string, string>) => today
      ? a.d.localeCompare(b.d) || a.c.localeCompare(b.c) || a.id.localeCompare(b.id)
      : b.c.localeCompare(a.c) || b.id.localeCompare(a.id);
    items.sort((a, b) => order(position(a), position(b)));
    if (query.limit === undefined && !query.cursor) return { items };

    // The cursor is the last row's place in the order, so a new inquiry does not repeat or skip rows.
    const after = decodeKey(query.cursor, { keys: today ? ['d', 'c', 'id'] : ['c', 'id'] }) as Record<string, string> | undefined;
    const rest = after ? items.filter((i) => order(position(i), after) > 0) : items;
    const page = rest.slice(0, Number(query.limit ?? LIST_PAGE));
    const hasMore = rest.length > page.length;
    return { items: page, hasMore, ...(hasMore && { lastEvaluatedKey: encodeKey(position(page[page.length - 1])) }) };
  }

  async summary(schoolId: string, context: RequestContext): Promise<InquirySummary> {
    const client = await this.open(schoolId, context);
    const timeZone = await this.timeZone(context);
    const today = localIsoDate(timeZone);
    const items = await this.every<Inquiry>(client, context, InquiryKeys.inquiryPrefix(schoolId));
    let oldestOpen: string | undefined;
    const byStage = Object.fromEntries(INQUIRY_STAGES.map((s) => [s, 0])) as Record<string, number>;
    const bySource = Object.fromEntries(INQUIRY_SOURCES.map((s) => [s, 0])) as Record<string, number>;
    let followUpsDue = 0;
    for (const i of items) {
      byStage[i.stage] = (byStage[i.stage] ?? 0) + 1;
      bySource[i.source] = (bySource[i.source] ?? 0) + 1;
      if (!INQUIRY_OPEN_STAGES.includes(i.stage)) continue;
      if (i.nextFollowUpOn && i.nextFollowUpOn <= today) followUpsDue += 1;
      if (!oldestOpen || i.createdAt < oldestOpen) oldestOpen = i.createdAt;
    }
    const ended = byStage.admitted + byStage.lost;
    return {
      total: items.length, byStage, bySource, followUpsDue,
      conversionRate: ended ? Math.round((byStage.admitted / ended) * 1000) / 1000 : null,
      ...(oldestOpen && { oldestOpenCreatedOn: localIsoDate(timeZone, new Date(oldestOpen)) }),
    };
  }

  async get(schoolId: string, inquiryId: string, context: RequestContext): Promise<Inquiry> {
    const client = await this.open(schoolId, context);
    return this.load(client, schoolId, inquiryId, context);
  }

  async create(body: CreateInquiryDto, context: RequestContext): Promise<Inquiry> {
    const client = await this.open(body.schoolId, context);
    const phone = this.phoneOf(body.guardian.phone);
    if (body.assignedStaffId) await this.staffExists(body.assignedStaffId, context);
    if (!body.confirmNew) {
      const open = await this.every<Inquiry>(client, context, InquiryKeys.inquiryPrefix(body.schoolId));
      const matches = likelyDuplicates(open.map((i) => ({ inquiryId: i.inquiryId, stage: i.stage, childGivenName: i.child.givenName, guardianPhone: i.guardian.phone })), body.child.givenName, phone);
      if (matches.length) {
        throw new ConflictException({ code: 'INQUIRY_LIKELY_DUPLICATE', message: 'An open inquiry for this child already exists; send confirmNew to record another', meta: { inquiryIds: matches.map((m) => m.inquiryId) } });
      }
    }
    const today = body.note ? await this.today(context) : undefined;
    const authorName = body.note ? await this.identityClient.getUserDisplayName(context.userId, context) : undefined;
    const now = new Date().toISOString();
    const inquiryId = randomUUID();
    const inquiry: Inquiry = {
      tenantId: context.tenantId,
      entityKey: InquiryKeys.inquiry(body.schoolId, inquiryId),
      entityType: 'INQUIRY',
      schoolId: body.schoolId,
      inquiryId,
      child: body.child as Inquiry['child'],
      gradeSought: body.gradeSought as string,
      academicYearId: body.academicYearId,
      guardian: { ...(body.guardian as Inquiry['guardian']), phone },
      source: body.source as string,
      stage: 'inquiry',
      nextFollowUpOn: body.nextFollowUpOn,
      assignedStaffId: body.assignedStaffId,
      lastActivityOn: today,
      activityCount: body.note ? 1 : 0,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId,
      version: 1,
    };
    const items: Parameters<AcademicAuditService['commit']>[2] = [
      { Put: { TableName: this.table(), Item: inquiry, ConditionExpression: 'attribute_not_exists(entityKey)' } },
    ];
    if (body.note) items.push({ Put: { TableName: this.table(), Item: this.activityRow(context, body.schoolId, inquiryId, 'note', body.note, today!, now, authorName), ConditionExpression: 'attribute_not_exists(entityKey)' } });
    items.push(...(await this.followUpPut(context, body.schoolId, inquiryId, body.nextFollowUpOn)));
    await this.audit.commit(client, context, items, [{
      schoolId: body.schoolId, action: 'INQUIRY_CREATED', target: { type: 'Inquiry', id: inquiryId },
      after: { stage: 'inquiry', source: inquiry.source, gradeSought: inquiry.gradeSought },
    }]);
    this.logger.log(`inquiry created: schoolId=${body.schoolId} inquiryId=${inquiryId} source=${inquiry.source}`);
    return inquiry;
  }

  async update(schoolId: string, inquiryId: string, body: UpdateInquiryDto, context: RequestContext): Promise<Inquiry> {
    const client = await this.open(schoolId, context);
    const current = await this.load(client, schoolId, inquiryId, context);
    if (body.version !== current.version) throw this.changed();
    if (current.stage === 'admitted') {
      throw new ConflictException({ code: 'INQUIRY_ADMITTED', message: 'An admitted inquiry is closed; change the student record instead', meta: { studentId: current.admittedStudentId } });
    }
    const stage = (body.stage ?? current.stage) as InquiryStage;
    const problem = stageChangeProblem(current.stage, stage);
    if (problem) throw new BadRequestException({ code: 'INQUIRY_STAGE_INVALID', message: problem, meta: { from: current.stage, to: stage } });
    if (body.assignedStaffId) await this.staffExists(body.assignedStaffId, context);

    const next: Inquiry = {
      ...current,
      ...(body.child && { child: body.child as Inquiry['child'] }),
      ...(body.gradeSought && { gradeSought: body.gradeSought }),
      ...(body.guardian && { guardian: { ...(body.guardian as Inquiry['guardian']), phone: this.phoneOf(body.guardian.phone as string) } }),
      ...(body.source && { source: body.source }),
      stage,
      updatedAt: new Date().toISOString(),
      updatedBy: context.userId,
      version: current.version + 1,
    };
    for (const field of ['academicYearId', 'nextFollowUpOn', 'assignedStaffId'] as const) {
      const value = body[field];
      if (value === null) delete next[field];
      else if (value !== undefined) next[field] = value;
    }
    if (stage !== 'lost') {
      delete next.lostReasonCode;
      delete next.lostReason;
    } else if (body.stage === 'lost') {
      next.lostReasonCode = body.lostReasonCode as InquiryLostReasonCode;
      if (body.lostReason) next.lostReason = body.lostReason;
      else delete next.lostReason;
    }

    const reminder = next.nextFollowUpOn !== current.nextFollowUpOn || next.assignedStaffId !== current.assignedStaffId
      ? await this.followUpPut(context, schoolId, inquiryId, next.nextFollowUpOn)
      : [];
    try {
      await this.audit.commit(client, context, [{ Put: {
        TableName: this.table(), Item: next,
        ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': current.version },
      } }, ...reminder], [{
        schoolId, action: current.stage === stage ? 'INQUIRY_UPDATED' : 'INQUIRY_STAGE_CHANGED', target: { type: 'Inquiry', id: inquiryId },
        before: { stage: current.stage, nextFollowUpOn: current.nextFollowUpOn ?? null, assignedStaffId: current.assignedStaffId ?? null },
        after: { stage, nextFollowUpOn: next.nextFollowUpOn ?? null, assignedStaffId: next.assignedStaffId ?? null, ...(stage === 'lost' && { lostReasonCode: next.lostReasonCode ?? null }) },
      }]);
    } catch (error) {
      if (failedAt(error, 0)) throw this.changed();
      throw error;
    }
    return next;
  }

  async activities(schoolId: string, inquiryId: string, context: RequestContext): Promise<{ items: InquiryActivity[] }> {
    const client = await this.open(schoolId, context);
    await this.load(client, schoolId, inquiryId, context);
    const items = await this.every<InquiryActivity>(client, context, InquiryKeys.activityPrefix(schoolId, inquiryId));
    return { items: items.sort((a, b) => b.occurredOn.localeCompare(a.occurredOn) || b.createdAt.localeCompare(a.createdAt)) };
  }

  /** The activity row and the inquiry's follow-up and counters change together; the inquiry must still exist. */
  async addActivity(schoolId: string, inquiryId: string, body: AddInquiryActivityDto, context: RequestContext): Promise<InquiryActivity> {
    const client = await this.open(schoolId, context);
    const current = await this.load(client, schoolId, inquiryId, context);
    const today = await this.today(context);
    const occurredOn = (body.occurredOn as string | undefined) ?? today;
    if (occurredOn > today) throw new BadRequestException({ code: 'INQUIRY_ACTIVITY_FUTURE', message: 'An activity is recorded on or after the day it happened', meta: { occurredOn, today } });
    const now = new Date().toISOString();
    const row = this.activityRow(context, schoolId, inquiryId, body.kind as string, body.note as string, occurredOn, now, await this.identityClient.getUserDisplayName(context.userId, context));

    const sets = ['activityCount = if_not_exists(activityCount, :zero) + :one', 'updatedAt = :now', 'updatedBy = :by', '#v = #v + :one'];
    const values: Record<string, unknown> = { ':zero': 0, ':one': 1, ':now': now, ':by': context.userId };
    if (!current.lastActivityOn || current.lastActivityOn <= occurredOn) { sets.push('lastActivityOn = :occ'); values[':occ'] = occurredOn; }
    if (body.nextFollowUpOn) { sets.push('nextFollowUpOn = :next'); values[':next'] = body.nextFollowUpOn; }
    const removes = body.nextFollowUpOn === null ? ' REMOVE nextFollowUpOn' : '';
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.table(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Update: {
          TableName: this.table(), Key: { tenantId: context.tenantId, entityKey: current.entityKey },
          UpdateExpression: `SET ${sets.join(', ')}${removes}`,
          ConditionExpression: 'attribute_exists(entityKey)',
          ExpressionAttributeNames: { '#v': 'version' },
          ExpressionAttributeValues: values,
        } },
        ...(body.nextFollowUpOn && body.nextFollowUpOn !== current.nextFollowUpOn ? await this.followUpPut(context, schoolId, inquiryId, body.nextFollowUpOn) : []),
      ], [{
        schoolId, action: 'INQUIRY_ACTIVITY_ADDED', target: { type: 'Inquiry', id: inquiryId },
        after: { activityId: row.activityId, kind: row.kind, occurredOn, ...(body.nextFollowUpOn !== undefined && { nextFollowUpOn: body.nextFollowUpOn }) },
      }]);
    } catch (error) {
      if (failedAt(error, 1)) throw this.changed();
      throw error;
    }
    return row;
  }

  /**
   * Admit the lead: the one-call admission runs with the inquiry id as its
   * requestId, then the inquiry is marked admitted with the student it made.
   * A retry after either step finishes the job without a second student.
   */
  async admit(schoolId: string, inquiryId: string, body: AdmitInquiryDto, context: RequestContext): Promise<{ inquiry: Inquiry; admission: AdmissionResponseDto; guardianPickupToConfirm: boolean }> {
    const client = await this.open(schoolId, context);
    const current = await this.load(client, schoolId, inquiryId, context);
    if (current.stage === 'lost') {
      throw new ConflictException({ code: 'INQUIRY_LOST', message: 'Reopen the inquiry before admitting it', meta: { inquiryId } });
    }
    const request = body.fromLead
      ? this.admissionFromLead(current, schoolId, body.fromLead, await this.intakeNote(client, current, context))
      : body.admission as AdmissionDto;
    const admission = await this.admissions.admit(schoolId, body.academicYearId as string, { ...request, requestId: inquiryId }, { ...context, schoolId });
    const guardianPickupToConfirm = !!body.fromLead;
    if (current.stage === 'admitted') {
      if (current.admittedStudentId !== admission.studentId) {
        this.logger.error(`inquiry ${inquiryId} admitted twice with different students: ${current.admittedStudentId} then ${admission.studentId}`);
      }
      return { inquiry: current, admission, guardianPickupToConfirm };
    }
    const now = new Date().toISOString();
    const next: Inquiry = {
      ...current, stage: 'admitted', admittedStudentId: admission.studentId, admittedEnrollmentId: admission.enrollmentId, admittedAt: now,
      academicYearId: body.academicYearId as string, updatedAt: now, updatedBy: context.userId, version: current.version + 1,
    };
    delete next.nextFollowUpOn;
    try {
      await this.audit.commit(client, context, [{ Put: {
        TableName: this.table(), Item: next,
        ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': current.version },
      } }], [{
        schoolId, action: 'INQUIRY_ADMITTED', target: { type: 'Inquiry', id: inquiryId },
        before: { stage: current.stage }, after: { stage: 'admitted', studentId: admission.studentId, enrollmentId: admission.enrollmentId },
      }]);
    } catch (error) {
      if (failedAt(error, 0)) {
        throw new ConflictException({ code: 'INQUIRY_CHANGED', message: 'The student was admitted, but the inquiry changed meanwhile; admit again to mark it', meta: { studentId: admission.studentId } });
      }
      throw error;
    }
    this.logger.log(`inquiry admitted: inquiryId=${inquiryId} studentId=${admission.studentId} outcome=${admission.outcome}`);
    return { inquiry: next, admission, guardianPickupToConfirm };
  }

  /**
   * The one-call admission body built from the lead. The guardian becomes the
   * new family's payer contact, so the family and its contact are created with
   * the student; a sibling's family is joined by familyId instead. Anything the
   * admission rules need that the lead lacks comes back as one 422 naming the
   * fields, so the office fills them on the same screen.
   */
  admissionFromLead(lead: Inquiry, schoolId: string, f: AdmitFromLeadDto, intakeNote?: string): AdmissionDto {
    const gradeLevel = f.gradeLevel ?? lead.gradeSought;
    const candidate = {
      student: {
        schoolId,
        firstName: lead.child.givenName,
        lastName: lead.child.familyName,
        dateOfBirth: f.dateOfBirth ?? lead.child.dateOfBirth,
        gender: f.gender ?? lead.child.gender,
        currentGradeLevel: gradeLevel,
        guardians: [guardianFromLead(lead)],
      },
      enrollment: {
        gradeLevel,
        enrollmentDate: f.enrollmentDate,
        ...(f.sectionId ? { sectionId: f.sectionId } : {}),
        notes: [`Inquiry source: ${SOURCE_WORDS[lead.source as InquirySource] ?? lead.source}`, intakeNote].filter(Boolean).join('\n').slice(0, 2000),
      },
      family: f.familyId
        ? { familyId: f.familyId }
        : { create: { name: `${lead.child.familyName} family`.slice(0, 120), primaryContact: { name: lead.guardian.name, phone: lead.guardian.phone.slice(0, 20), ...(lead.guardian.email ? { email: lead.guardian.email } : {}) } } },
    };
    const parsed = admissionSchema.safeParse(candidate);
    if (!parsed.success) {
      const missing = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))];
      throw new UnprocessableEntityException({ code: 'INQUIRY_ADMIT_DETAILS_MISSING', message: 'The lead lacks details the admission needs; add them and admit again', meta: { fields: missing } });
    }
    return parsed.data;
  }

  /** The note taken with the inquiry itself (written in the same instant), not the later call log. */
  private async intakeNote(client: DynamoDBDocumentClient, lead: Inquiry, context: RequestContext): Promise<string | undefined> {
    const rows = await this.every<InquiryActivity>(client, context, InquiryKeys.activityPrefix(lead.schoolId, lead.inquiryId));
    return rows.find((a) => a.createdAt === lead.createdAt)?.note;
  }

  /**
   * The reminder for the follow-up day, written with the inquiry: an outbox item
   * due at 08:00 on the school's clock. A moved day gets a new item and the old
   * one finds the inquiry changed and sends nothing.
   */
  private async followUpPut(context: RequestContext, schoolId: string, inquiryId: string, followUpOn: string | undefined): Promise<Parameters<AcademicAuditService['commit']>[2]> {
    if (!followUpOn || !(await academicFlagOn('acadInquiryReminders', context.tenantId))) return [];
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    const item = inquiryFollowUpItem(context.tenantId, { schoolId, inquiryId, followUpOn, dueAt: followUpDueAt(followUpOn, timeZone) });
    return [new AcademicsOutbox(this.dynamoDb).transactPut(item)];
  }

  private activityRow(context: RequestContext, schoolId: string, inquiryId: string, kind: string, note: string, occurredOn: string, now: string, createdByName?: string): InquiryActivity {
    const activityId = randomUUID();
    return {
      tenantId: context.tenantId,
      entityKey: InquiryKeys.activity(schoolId, inquiryId, now, activityId),
      entityType: 'INQUIRY_ACTIVITY',
      schoolId, inquiryId, activityId, kind, note, occurredOn,
      createdAt: now, createdBy: context.userId,
      ...(createdByName && { createdByName }),
    };
  }

  /** Flag on, and the caller sees the whole school: inquiries are front-office records, not a class's. */
  private async open(schoolId: string, context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadInquiries', context.tenantId))) {
      throw new ConflictException({ code: 'INQUIRIES_DISABLED', message: 'Admissions inquiries are not turned on for this tenant', meta: { flag: 'acadInquiries' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'INQUIRY_SCHOOL_ONLY', message: 'Inquiries are kept by school-wide staff', meta: { schoolId } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, inquiryId: string, context: RequestContext): Promise<Inquiry> {
    const i = await this.dynamoDb.getItem<Inquiry>(client, context.tenantId, InquiryKeys.inquiry(schoolId, inquiryId), true);
    if (!i) throw new NotFoundException({ code: 'INQUIRY_NOT_FOUND', message: 'No such inquiry at this school', meta: { inquiryId } });
    return i;
  }

  private phoneOf(raw: string): string {
    try {
      return normalisePhone(raw);
    } catch (error) {
      throw new BadRequestException({ code: 'INQUIRY_PHONE_INVALID', message: (error as Error).message, meta: { field: 'guardian.phone' } });
    }
  }

  private async staffExists(staffId: string, context: RequestContext): Promise<void> {
    if (!(await this.identityClient.getStaffIfExists(staffId, context))) {
      throw new NotFoundException({ code: 'INQUIRY_STAFF_NOT_FOUND', message: 'No staff member has this id', meta: { staffId } });
    }
  }

  /** The school's own day; a missing time zone refuses rather than dating by UTC. */
  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.timeZone(context));
  }

  private async timeZone(context: RequestContext): Promise<string> {
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    if (!timeZone) throw new ServiceUnavailableException({ code: 'INQUIRY_TIMEZONE_UNAVAILABLE', message: 'The school\'s time zone could not be read; try again', meta: {} });
    return timeZone;
  }

  private changed(): ConflictException {
    return new ConflictException({ code: 'INQUIRY_CHANGED', message: 'The inquiry changed meanwhile; read it again and retry', meta: {} });
  }

  private async every<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, PAGE);
  }

  private table(): string {
    return this.dynamoDb.getTableName();
  }
}
