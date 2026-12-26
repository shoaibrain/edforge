/**
 * Finance reads the identity and academics rows billing needs through its own
 * tenant-tagged session instead of their `/internal/*` routes (Platform Core
 * 3.B07/3.B08, decision `docs/decisions/core-internal-transport.md`).
 *
 * The client comes from the TokenVendingMachine, tagged with the tenant in the
 * caller's verified JWT. The finance ABAC role reads the other tables only under
 * `dynamodb:LeadingKeys = ${aws:PrincipalTag/tenant}`
 * (`TenantTemplateStack.applyFinanceDirectReadGrant`), so a tenant id that
 * disagrees with the token is refused by IAM, not by this code.
 */

import { DynamoDBDocumentClient, GetCommand, QueryCommand, QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { contactBlockOf, type ContactBlock, type ContactGuardian } from '@app/common-utils';
import type { RequestContext } from '../entities/base.entity';
import type { AcademicYearRow, SchoolTermRow } from './identity-client.service';

const MAX_PAGES = 20;
const academicsTable = () => process.env.ACADEMICS_TABLE_NAME || 'edforge-academics-basic';

export interface PayerContact {
  name: string;
  relationship?: string;
  phone?: string;
  source: 'contact' | 'guardian';
}

/** Concurrent GetItems per payer-contact read: the academics grant has no BatchGetItem. */
const PAYER_CONTACT_CONCURRENCY = 8;

export interface StudentEnrollmentRecord {
  enrollmentType?: string | null;
  entryDate?: string;
  entrySource?: string;
}

type ClientFor = (tenantId: string, jwtToken: string) => Promise<DynamoDBDocumentClient>;

export class DirectReads {
  constructor(private readonly clientFor: ClientFor) {}

  /** Every academic year of the school, read to the end. Throws on any failure. */
  async academicYears(schoolId: string, context: RequestContext): Promise<AcademicYearRow[]> {
    const items = await this.queryAll(
      context,
      process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      `SCHOOL#${schoolId}#YEAR#`,
      { filter: 'entityType = :entityType', values: { ':entityType': 'ACADEMIC_YEAR' } },
    );
    return items.flatMap((y) =>
      typeof y.yearId === 'string' && typeof y.name === 'string'
        ? [{
            yearId: y.yearId,
            name: y.name,
            ...(typeof y.shortName === 'string' && y.shortName ? { shortName: y.shortName } : {}),
            startDate: typeof y.startDate === 'string' ? y.startDate : undefined,
            endDate: typeof y.endDate === 'string' ? y.endDate : undefined,
          }]
        : [],
    );
  }

  /**
   * #1515 — the live terms of one academic year (identity `TERM` rows under
   * the year), in sequence order. A deleted or inactive term is left out.
   * Throws on any failure.
   */
  async termsForYear(schoolId: string, yearId: string, context: RequestContext): Promise<SchoolTermRow[]> {
    const items = await this.queryAll(
      context,
      process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      `SCHOOL#${schoolId}#YEAR#${yearId}#TERM#`,
      { filter: 'entityType = :entityType', values: { ':entityType': 'TERM' } },
    );
    return items
      .filter((t) => t.isActive !== false && !t.deletedAt)
      .flatMap((t) => typeof t.termId === 'string' && typeof t.name === 'string' && typeof t.startDate === 'string' && typeof t.endDate === 'string'
        ? [{
            termId: t.termId,
            name: t.name,
            ...(typeof t.shortName === 'string' && t.shortName ? { shortName: t.shortName } : {}),
            sequence: typeof t.sequence === 'number' ? t.sequence : 0,
            startDate: t.startDate.slice(0, 10),
            endDate: t.endDate.slice(0, 10),
          }]
        : [])
      .sort((a, b) => a.sequence - b.sequence || a.startDate.localeCompare(b.startDate));
  }

  /** `studentId → enrollment type` for every enrollment of the school year. Throws on any failure. */
  async enrollmentTypesForYear(schoolId: string, academicYearId: string, context: RequestContext): Promise<Map<string, string>> {
    const items = await this.queryAll(context, academicsTable(), `ENROLLMENT#${schoolId}#${academicYearId}#`);
    const types = new Map<string, string>();
    for (const e of items) {
      if (typeof e.studentId === 'string' && typeof e.enrollmentType === 'string' && e.studentId && e.enrollmentType) {
        types.set(e.studentId, e.enrollmentType);
      }
    }
    return types;
  }

  /**
   * One student's enrollment for the school year, in the shape academics'
   * internal route answers: `enrollmentType` null when not enrolled; the entry
   * date falls back to the enrollment date as academics does.
   */
  async studentEnrollment(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<StudentEnrollmentRecord> {
    const client = await this.clientFor(context.tenantId, context.jwtToken);
    const result = await client.send(new GetCommand({
      TableName: academicsTable(),
      Key: { tenantId: context.tenantId, entityKey: `ENROLLMENT#${schoolId}#${academicYearId}#${studentId}` },
    }));
    const e = result.Item as Record<string, unknown> | undefined;
    if (!e) return { enrollmentType: null };
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const entryDate = str(e.entryDate) ?? str(e.enrollmentDate);
    const entrySource = str(e.entrySource);
    return {
      enrollmentType: str(e.enrollmentType) ?? null,
      ...(entryDate && { entryDate }),
      ...(entrySource && { entrySource }),
    };
  }

  /**
   * Per student, who to call about the account: the primary guardian on the
   * academics student row (else the first one), skipping anyone marked "no
   * contact" on this child or any other (`contactBlockOf`), with the name and phone of the linked Contact row when it is
   * live. Null when no guardian can be contacted; a student whose row could
   * not be read is left out of the map.
   */
  async payerContacts(studentIds: readonly string[], context: RequestContext): Promise<Map<string, PayerContact | null>> {
    const client = await this.clientFor(context.tenantId, context.jwtToken);
    const get = async (entityKey: string) =>
      (await client.send(new GetCommand({ TableName: academicsTable(), Key: { tenantId: context.tenantId, entityKey } })))
        .Item as Record<string, unknown> | undefined;
    const contacts = new Map<string, PayerContact | null>();
    const ids = [...new Set(studentIds)];
    if (ids.length === 0) return contacts;
    const block = await this.contactBlock(context);
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const studentId = ids[next++];
        let student: Record<string, unknown> | undefined;
        try {
          student = await get(`STUDENT#${studentId}`);
        } catch {
          continue;
        }
        const guardian = pickGuardian(student?.guardians, block);
        if (!guardian) {
          contacts.set(studentId, null);
          continue;
        }
        let contact: Record<string, unknown> | undefined;
        if (str(guardian.contactId)) {
          contact = await get(`CONTACT#${str(guardian.contactId)}`).catch(() => undefined);
          if (contact?.isActive === false) contact = undefined;
        }
        contacts.set(studentId, toPayerContact(guardian, contact));
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAYER_CONTACT_CONCURRENCY, ids.length) }, worker));
    return contacts;
  }

  /** The tenant's one "no contact" answer, from every student record. */
  private async contactBlock(context: RequestContext): Promise<ContactBlock> {
    const students = await this.queryAll(context, academicsTable(), 'STUDENT#', { filter: 'entityType = :entityType', values: { ':entityType': 'STUDENT' } });
    return contactBlockOf(students.flatMap((s) => (Array.isArray(s.guardians) ? (s.guardians as ContactGuardian[]) : [])));
  }

  private async queryAll(
    context: RequestContext,
    tableName: string,
    skPrefix: string,
    opts: { filter?: string; values?: Record<string, unknown> } = {},
  ): Promise<Record<string, unknown>[]> {
    const client = await this.clientFor(context.tenantId, context.jwtToken);
    const items: Record<string, unknown>[] = [];
    let startKey: QueryCommandOutput['LastEvaluatedKey'];
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'tenantId = :tenantId AND begins_with(entityKey, :skPrefix)',
        FilterExpression: opts.filter,
        ExpressionAttributeValues: { ':tenantId': context.tenantId, ':skPrefix': skPrefix, ...opts.values },
        ExclusiveStartKey: startKey,
      }));
      items.push(...((result.Items ?? []) as Record<string, unknown>[]));
      startKey = result.LastEvaluatedKey;
      if (!startKey) return items;
    }
    throw new Error(`${tableName} ${skPrefix.split('#')[0]} read still unfinished after ${MAX_PAGES} pages`);
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function pickGuardian(guardians: unknown, block: ContactBlock): Record<string, unknown> | undefined {
  if (!Array.isArray(guardians)) return undefined;
  const usable = guardians.filter(
    (g): g is Record<string, unknown> => !!g && typeof g === 'object' && (g as Record<string, unknown>).contactRestricted !== true && !block.person(g as ContactGuardian),
  );
  return usable.find((g) => g.isPrimary === true) ?? usable[0];
}

function toPayerContact(guardian: Record<string, unknown>, contact: Record<string, unknown> | undefined): PayerContact | null {
  const nameOf = (row: Record<string, unknown> | undefined) =>
    row ? [str(row.firstName), str(row.lastName)].filter(Boolean).join(' ') : '';
  const name = nameOf(contact) || nameOf(guardian);
  if (!name) return null;
  const relationship = str(guardian.relationship);
  const phone = str(contact?.phone) ?? str(guardian.phone);
  return {
    name,
    ...(relationship && { relationship }),
    ...(phone && { phone }),
    source: contact ? 'contact' : 'guardian',
  };
}
