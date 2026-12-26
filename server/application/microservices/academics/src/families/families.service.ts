/**
 * FamiliesService — EPIC-FB Sprint FB-1.3 / FB-1.4 / FB-1.5
 *
 * CRUD for the FamilyGroup entity plus member link/unlink and the
 * student-family view. Families are school-scoped (V1: same-school
 * families only, epic §3.1) and soft-deleted via `isActive` — deactivated
 * families are excluded from every read and `isActive` is never emitted
 * in response DTOs (P1d).
 *
 * **Single-family invariant (V1): a student belongs to at most one family.**
 * Enforced at link time by a GSI2 pre-check (gsi2pk = bare studentId,
 * gsi2sk begins_with 'FAMILY#') followed by a conditional put with
 * `attribute_not_exists(entityKey)` on the member row. See the residual-race
 * note on `addMember`.
 *
 * Audit: create, update and member link are written with their audit row
 * through AcademicAuditService (#1625); every mutation also logs actor and
 * target ids. No EventBridge family events — the
 * epic's adversarial review dropped them as consumer-less (Appendix B #9);
 * FamiliesModule is therefore excluded from the module-wiring spec's
 * AcademicsEventsService write-path check.
 *
 * @see docs/family-billing/family-billing-agreements-epic.md §3.1
 */

import {
  Injectable,
  Logger,
  Optional,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import {
  FamilyEntity,
  FamilyMemberEntity,
  createFamilyEntity,
  createFamilyMemberEntity,
  familyGsi1sk,
} from '../common/entities/family.entity';
import { Student } from '../common/entities/student.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import {
  familyEntityToDto,
  familyMemberEntityToDto,
} from '../common/mappers/family.mapper';
import type {
  FamilyDetailResponseDto,
  FamilyListResponseDto,
  FamilyPrimaryContactDto,
  FamilyResponseDto,
  FamilyMemberDto,
  StudentFamilyViewDto,
  CreateFamilyDto,
  UpdateFamilyDto,
  AddFamilyMemberDto,
} from '@aibrains/shared-types';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Guardian } from '../common/entities/student.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { ContactsService } from '../students/contacts/contacts.service';
import {
  contactToPrimaryContact,
  type TransactItem,
} from '../students/contacts/contact-rows';
import { matchesPrimaryContact, normaliseEmail, normalisePhone } from '../students/contacts/contact-match';
import { readingGuardians } from '../common/record-access';
import { loadContactBlock, type ContactBlock } from '../messaging/contact-block';

export interface ListFamiliesParams {
  /** Case-insensitive name-prefix filter (matched against gsi1sk uppercase). */
  namePrefix?: string;
  limit?: number;
  cursor?: string;
}

function isConditionalCheckFailed(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException';
}

function cancelledAt(err: unknown, index: number): boolean {
  return (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
}

/**
 * #1625 (HQ ruling) — the payer a newly added child brings to a family with
 * none: the first of the child's guardians (primary first) that has a Contact
 * and matches the family's typed `primaryContact` by phone, email or full
 * name. No match leaves the family as typed.
 */
export function autoPayerFor(family: Pick<FamilyEntity, 'payerContactId' | 'primaryContact'>, guardians: Guardian[] = []): Guardian | undefined {
  if (family.payerContactId) return undefined;
  const ordered = [...guardians.filter((g) => g.isPrimary), ...guardians.filter((g) => !g.isPrimary)];
  return ordered.find((g) => g.contactId && matchesPrimaryContact(family.primaryContact, g));
}

/** The typed snapshot with the payer's phone and email filled where it had none; the typed name is kept. */
function fillMissing(primary: FamilyPrimaryContactDto, g: Pick<Guardian, 'phone' | 'email'>): FamilyPrimaryContactDto {
  return {
    ...primary,
    ...(!primary.phone && g.phone && { phone: g.phone.slice(0, 20) }),
    ...(!primary.email && g.email && { email: g.email }),
  };
}

/** Whether the family's typed payer contact is someone marked "no contact" on a child. */
const payerMarked = (block: ContactBlock, f: Pick<FamilyResponseDto, 'primaryContact' | 'payerContactId'>): boolean =>
  block.person({ contactId: f.payerContactId, email: f.primaryContact?.email, phone: f.primaryContact?.phone });

/** A Teacher keeps the number to call and gets no email. */
function withoutEmail(dto: FamilyResponseDto): FamilyResponseDto {
  const { email: _, ...primaryContact } = dto.primaryContact ?? ({} as FamilyPrimaryContactDto);
  return { ...dto, ...(dto.primaryContact && { primaryContact: primaryContact as FamilyPrimaryContactDto }) };
}

/**
 * A guardian's copy: no staff notes, and the contact's phone and email only
 * when it names a guardian of one of the reader's own children who is not
 * contact-restricted (the reader themselves always counts).
 */
function forFamilyReader(dto: FamilyResponseDto, userId: string, children: Student[], block: ContactBlock): FamilyResponseDto {
  const named = children
    .filter((c) => readingGuardians(c).some((g) => g.userId === userId))
    .flatMap((c) => c.guardians ?? [])
    .filter((g) => matchesPrimaryContact(dto.primaryContact, g));
  const show = named.length > 0 && named.every((g) => g.userId === userId || !block.person(g));
  const { notes: _, ...rest } = dto;
  return show || !dto.primaryContact ? rest : { ...rest, primaryContact: { name: dto.primaryContact.name } };
}

const samePrimaryContact = (a: FamilyPrimaryContactDto | undefined, b: FamilyPrimaryContactDto | undefined): boolean =>
  !!a && !!b && a.name.trim().toLowerCase() === b.name.trim().toLowerCase()
  && normalisePhone(a.phone) === normalisePhone(b.phone) && normaliseEmail(a.email) === normaliseEmail(b.email);

@Injectable()
export class FamiliesService {
  private readonly logger = new Logger(FamiliesService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    @Optional() private readonly contacts?: ContactsService,
    @Optional() private readonly audit?: AcademicAuditService,
  ) {}

  // ============================================================================
  // FB-1.3 — CRUD
  // ============================================================================

  async createFamily(
    schoolId: string,
    dto: CreateFamilyDto,
    context: RequestContext,
  ): Promise<FamilyResponseDto> {
    this.logger.debug(`createFamily: entry, schoolId=${schoolId} name=${dto.name}`);
    if (!dto.primaryContact && !dto.payerContactId) {
      throw new BadRequestException({ code: 'FAMILY_CONTACT_REQUIRED', message: 'Give a primaryContact or a payerContactId' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const payer = dto.payerContactId ? await this.requireContacts().resolvePayer(client, context.tenantId, schoolId, dto.payerContactId) : undefined;

    const familyId = uuid();
    const entity = createFamilyEntity(context.tenantId, familyId, schoolId, {
      name: dto.name,
      primaryContact: payer ? contactToPrimaryContact(payer) : dto.primaryContact!,
      payerContactId: payer?.contactId,
      notes: dto.notes,
      createdBy: context.userId,
    });

    const put: TransactItem = { Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } };
    if (this.audit) {
      await this.audit.commit(client, context, [put], [{
        schoolId, action: 'FAMILY_CREATED', target: { type: 'Family', id: familyId },
        after: { fields: Object.keys(dto).filter((k) => k !== 'schoolId').sort(), ...(payer && { payerContactId: payer.contactId }) },
      }]);
    } else {
      await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    }

    this.logger.log(
      `Family created: familyId=${familyId} schoolId=${schoolId} by=${context.userId}`,
    );
    const [created] = await this.withoutMarkedContacts([familyEntityToDto(entity)], context.tenantId);
    return created;
  }

  async getFamily(
    familyId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<FamilyDetailResponseDto> {
    this.logger.debug(`getFamily: entry, familyId=${familyId} schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.getActiveFamilyOrThrow(client, context.tenantId, familyId, schoolId);
    const [family] = await this.withoutMarkedContacts([familyEntityToDto(entity)], context.tenantId);
    if (!this.contacts) return { ...family, guardians: [] };
    const members = await this.dynamoDBClient.query<FamilyMemberEntity>(client, context.tenantId, `FAMILY_MEMBER#${familyId}#`);
    const guardians = await this.contacts.familyGuardians(client, context, schoolId, entity.payerContactId, members.items.map((m) => m.studentId));
    return { ...family, guardians };
  }

  async listFamilies(
    schoolId: string,
    params: ListFamiliesParams,
    context: RequestContext,
  ): Promise<FamilyListResponseDto> {
    const { namePrefix, limit = 50, cursor } = params;
    this.logger.debug(
      `listFamilies: entry, schoolId=${schoolId} namePrefix=${namePrefix ?? '*'} limit=${limit}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    let exclusiveStartKey: Record<string, unknown> | undefined;
    if (cursor) {
      try {
        exclusiveStartKey = JSON.parse(Buffer.from(cursor, 'base64').toString());
      } catch {
        throw new BadRequestException('Invalid cursor');
      }
    }

    const skPrefix = namePrefix
      ? `FAMILY#${namePrefix.toUpperCase()}`
      : 'FAMILY#';

    const result = await this.dynamoDBClient.queryGSIFilled<FamilyEntity>(
      client,
      'GSI1',
      GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      skPrefix,
      'begins_with',
      'isActive = :isActive',
      { ':isActive': true },
      undefined,
      limit,
      true,
      exclusiveStartKey,
    );

    return {
      items: await this.withoutMarkedContacts(result.items.map(familyEntityToDto), context.tenantId),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  async updateFamily(
    familyId: string,
    schoolId: string,
    dto: UpdateFamilyDto,
    context: RequestContext,
  ): Promise<FamilyResponseDto> {
    this.logger.debug(
      `updateFamily: entry, familyId=${familyId} schoolId=${schoolId} fields=${Object.keys(dto).join(',')}`,
    );
    if (dto.name === undefined && dto.primaryContact === undefined && dto.payerContactId === undefined && dto.notes === undefined) {
      throw new BadRequestException('Update body must contain at least one field');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getActiveFamilyOrThrow(client, context.tenantId, familyId, schoolId);
    dto = await this.keepWithheldContact(dto, existing, context.tenantId);

    const now = new Date().toISOString();
    const updateParts: string[] = [
      'updatedAt = :updatedAt',
      'updatedBy = :updatedBy',
      'version = version + :inc',
    ];
    const expressionValues: Record<string, unknown> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
      ':currentVersion': existing.version,
    };
    const expressionNames: Record<string, string> = {};

    if (dto.name !== undefined) {
      // `name` is a DDB reserved word — alias via #name. A name change must
      // also re-key gsi1sk (FAMILY#{NAME_UPPERCASE}) or prefix search drifts.
      updateParts.push('#name = :name', 'gsi1sk = :gsi1sk');
      expressionNames['#name'] = 'name';
      expressionValues[':name'] = dto.name;
      expressionValues[':gsi1sk'] = familyGsi1sk(dto.name);
    }
    const removeParts: string[] = [];
    const payer = await this.payerUpdate(client, context, schoolId, existing, dto);
    if (payer.primaryContact !== undefined) {
      updateParts.push('primaryContact = :primaryContact');
      expressionValues[':primaryContact'] = payer.primaryContact;
    }
    if (payer.payerContactId) {
      updateParts.push('payerContactId = :payerContactId', 'contactIds = :contactIds');
      expressionValues[':payerContactId'] = payer.payerContactId;
      expressionValues[':contactIds'] = [...new Set([...(existing.contactIds ?? []), payer.payerContactId])];
    }
    if (payer.removePayer) removeParts.push('payerContactId');
    if (dto.notes !== undefined) {
      updateParts.push('notes = :notes');
      expressionValues[':notes'] = dto.notes;
    }

    const updateExpression = `SET ${updateParts.join(', ')}${removeParts.length ? ` REMOVE ${removeParts.join(', ')}` : ''}`;
    const names = Object.keys(expressionNames).length > 0 ? expressionNames : undefined;
    let updated: FamilyEntity;
    try {
      if (this.audit) {
        await this.audit.commit(client, context, [{
          Update: {
            TableName: this.dynamoDBClient.getTableName(),
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.family(familyId) },
            UpdateExpression: updateExpression,
            ConditionExpression: 'version = :currentVersion',
            ExpressionAttributeValues: expressionValues,
            ...(names && { ExpressionAttributeNames: names }),
          },
        }], [{
          schoolId, action: 'FAMILY_UPDATED', target: { type: 'Family', id: familyId },
          before: { fields: Object.keys(dto).sort() },
          after: { fields: Object.keys(dto).sort(), ...(payer.payerContactId && { payerContactId: payer.payerContactId }), ...(payer.removePayer && { payerContactId: null }) },
        }]);
        updated = (await this.dynamoDBClient.getItem<FamilyEntity>(client, context.tenantId, EntityKeyBuilder.family(familyId), true))!;
      } else {
        updated = await this.dynamoDBClient.updateItem<FamilyEntity>(
          client,
          context.tenantId,
          EntityKeyBuilder.family(familyId),
          updateExpression,
          expressionValues,
          'version = :currentVersion',
          names,
        );
      }
    } catch (err) {
      // Review F5 — the version-guard condition failing means another
      // writer got in between the read and this update; surface a 409
      // (addMember's isConditionalCheckFailed idiom) instead of a raw 500.
      if (isConditionalCheckFailed(err)) {
        throw new ConflictException('Family was modified concurrently; refresh and retry');
      }
      throw err;
    }

    this.logger.log(
      `Family updated: familyId=${familyId} schoolId=${schoolId} fields=${Object.keys(dto).join(',')} by=${context.userId}`,
    );
    const [response] = await this.withoutMarkedContacts([familyEntityToDto(updated)], context.tenantId);
    return response;
  }

  /**
   * Soft-delete: flips `isActive=false`. Member rows are retained — the
   * student-family view and the single-family invariant both treat members
   * of a deactivated family as unlinked. Idempotent: a second DELETE is a
   * no-op.
   */
  async deactivateFamily(
    familyId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    this.logger.debug(`deactivateFamily: entry, familyId=${familyId} schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const existing = await this.getFamilyOrThrow(client, context.tenantId, familyId, schoolId);
    if (!existing.isActive) {
      this.logger.debug(
        `deactivateFamily: family ${familyId} is already inactive; idempotent no-op`,
      );
      return;
    }

    try {
      await this.dynamoDBClient.updateItem<FamilyEntity>(
        client,
        context.tenantId,
        EntityKeyBuilder.family(familyId),
        'SET isActive = :isActive, updatedAt = :updatedAt, updatedBy = :updatedBy, version = version + :inc',
        {
          ':isActive': false,
          ':updatedAt': new Date().toISOString(),
          ':updatedBy': context.userId,
          ':inc': 1,
          ':currentVersion': existing.version,
        },
        'version = :currentVersion',
      );
    } catch (err) {
      // Review F5 — same 409 mapping as updateFamily / addMember.
      if (isConditionalCheckFailed(err)) {
        throw new ConflictException('Family was modified concurrently; refresh and retry');
      }
      throw err;
    }

    this.logger.log(
      `Family deactivated: familyId=${familyId} schoolId=${schoolId} by=${context.userId}`,
    );
  }

  // ============================================================================
  // FB-1.4 — link / unlink
  // ============================================================================

  /**
   * Link a student into a family.
   *
   * Single-family invariant: GSI2 pre-check (any member row whose family is
   * still live → 409) + `attribute_not_exists(entityKey)` conditional put.
   * The residual race — two concurrent links to *different* families both
   * passing the pre-check — is accepted per epic §3.1 with eyes open:
   * family membership DOES feed money paths (sibling-discount counts,
   * family open-invoices/summary, family payments), so a double-link is
   * not consequence-free — its worst case is a sibling discount computed
   * against a briefly-wrong family, self-correcting on the next
   * generation after the operator repairs the link. The window is a GSI2
   * eventual-consistency gap on an operator-driven action; agreements,
   * where a race means double-billing, get a real lock entity instead
   * (FB-3.5). External review 2026-07-05 flagged the original "no
   * financial consequence" wording as overstated; owner accepted the
   * design with this corrected rationale.
   */
  async addMember(
    familyId: string,
    schoolId: string,
    dto: AddFamilyMemberDto,
    context: RequestContext,
  ): Promise<FamilyMemberDto> {
    const { studentId } = dto;
    this.logger.debug(
      `addMember: entry, familyId=${familyId} schoolId=${schoolId} studentId=${studentId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const family = await this.getActiveFamilyOrThrow(client, context.tenantId, familyId, schoolId);

    const student = await this.dynamoDBClient.getItem<Student>(
      client,
      context.tenantId,
      EntityKeyBuilder.student(studentId),
    );
    if (!student) {
      throw new NotFoundException(`Student ${studentId} not found`);
    }
    if (student.primarySchoolId !== schoolId) {
      throw new BadRequestException(
        `Student ${studentId} does not belong to school ${schoolId} (V1: same-school families only)`,
      );
    }

    const existingFamilyId = await this.findLiveFamilyIdForStudent(
      client,
      context.tenantId,
      studentId,
    );
    if (existingFamilyId) {
      throw new ConflictException(
        `Student ${studentId} already belongs to family ${existingFamilyId}`,
      );
    }

    const entity = createFamilyMemberEntity(context.tenantId, familyId, studentId, {
      studentName: `${student.firstName} ${student.lastName}`.trim(),
      relationshipNote: dto.relationshipNote,
      addedBy: context.userId,
    });

    const familyChange = this.memberContactChange(family, student.guardians);
    try {
      if (this.audit) {
        const table = this.dynamoDBClient.getTableName();
        const items: TransactItem[] = [{ Put: { TableName: table, Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } }];
        if (familyChange) items.push({ Update: { TableName: table, Key: { tenantId: context.tenantId, entityKey: family.entityKey }, ...familyChange.update } });
        await this.audit.commit(client, context, items, [{
          schoolId, action: 'FAMILY_MEMBER_ADDED', target: { type: 'Family', id: familyId },
          after: { studentId, ...(familyChange?.payerContactId && { payerContactId: familyChange.payerContactId }) },
        }]);
      } else {
        await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
      }
    } catch (err) {
      if (cancelledAt(err, 1)) throw new ConflictException('Family was modified concurrently; refresh and retry');
      if (isConditionalCheckFailed(err)) {
        // Lost a same-row race — the member row appeared between the
        // pre-check and the put.
        throw new ConflictException(
          `Student ${studentId} is already a member of family ${familyId}`,
        );
      }
      throw err;
    }

    this.logger.log(
      `FamilyMember linked: familyId=${familyId} studentId=${studentId} schoolId=${schoolId} by=${context.userId}`,
    );
    return familyMemberEntityToDto(entity);
  }

  /**
   * Unlink a student from a family. Idempotent: deleting an absent member
   * row is not an error (DDB DeleteItem without a condition succeeds).
   * Works on deactivated families too (membership cleanup).
   */
  async removeMember(
    familyId: string,
    schoolId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<void> {
    this.logger.debug(
      `removeMember: entry, familyId=${familyId} schoolId=${schoolId} studentId=${studentId}`,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    await this.getFamilyOrThrow(client, context.tenantId, familyId, schoolId);

    await this.dynamoDBClient.deleteItem(
      client,
      context.tenantId,
      EntityKeyBuilder.familyMember(familyId, studentId),
    );

    this.logger.log(
      `FamilyMember unlinked: familyId=${familyId} studentId=${studentId} schoolId=${schoolId} by=${context.userId}`,
    );
  }

  // ============================================================================
  // FB-1.5 — student family view
  // ============================================================================

  /**
   * Resolve the family + siblings for a student. 200-with-null contract:
   * an unlinked student (or one whose only family link points at a
   * deactivated family) returns `{ family: null, siblings: [] }`, never 404.
   *
   * Sibling `gradeLevel` comes from ONE batch get of the sibling student
   * rows (`currentGradeLevel`) — no per-sibling queries. Withdrawn siblings
   * stay in the list (family membership is explicit; withdrawal does not
   * unlink).
   */
  async getStudentFamily(
    studentId: string,
    schoolId: string,
    context: RequestContext,
    opts: { siblingsLinkedTo?: string; fullContact?: boolean } = {},
  ): Promise<StudentFamilyViewDto> {
    this.logger.debug(`getStudentFamily: entry, studentId=${studentId} schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const family = await this.findLiveFamilyForStudent(
      client,
      context.tenantId,
      studentId,
      schoolId,
    );
    if (!family) {
      return { family: null, siblings: [] };
    }

    const members = await this.dynamoDBClient.query<FamilyMemberEntity>(
      client,
      context.tenantId,
      `FAMILY_MEMBER#${family.familyId}#`,
    );
    const siblingRows = members.items.filter((m) => m.studentId !== studentId);

    const studentRows = await this.dynamoDBClient.batchGetItems<Student>(
      client,
      siblingRows.map((m) => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.student(m.studentId),
      })),
    );
    const siblingStudentById = new Map<string, Student>();
    for (const s of studentRows) {
      siblingStudentById.set(s.studentId, s);
    }

    // CORE-11.B04 (POL-04) — a guardian sees only their own linked children
    // among the siblings, not other children of the family group.
    const linkedTo = opts.siblingsLinkedTo;
    const visibleSiblings = linkedTo
      ? siblingRows.filter((m) => readingGuardians(siblingStudentById.get(m.studentId)).some((g) => g.userId === linkedTo))
      : siblingRows;
    const dto = familyEntityToDto(family);
    const [staffDto] = linkedTo ? [dto] : await this.withoutMarkedContacts([dto], context.tenantId);
    return {
      // Cut as the student record is for the same reader.
      family: linkedTo
        ? forFamilyReader(dto, linkedTo, await this.ownChildren(client, context.tenantId, studentId, siblingStudentById), await loadContactBlock(this.dynamoDBClient, context.tenantId))
        : opts.fullContact ? staffDto : withoutEmail(staffDto),
      siblings: visibleSiblings.map((m) => ({
        studentId: m.studentId,
        studentName: m.studentName,
        gradeLevel: siblingStudentById.get(m.studentId)?.currentGradeLevel,
        // FB-5.1 — same batch-fetched row as gradeLevel; feeds finance's
        // active-sibling count for sibling discount rules.
        status: siblingStudentById.get(m.studentId)?.status,
      })),
    };
  }

  /** Staff reads name a marked payer contact and leave out the phone and email. */
  private async withoutMarkedContacts<T extends FamilyResponseDto>(families: T[], tenantId: string): Promise<T[]> {
    if (!families.some((f) => f.primaryContact?.phone || f.primaryContact?.email)) return families;
    const block = await loadContactBlock(this.dynamoDBClient, tenantId);
    return families.map((f) => (f.primaryContact && payerMarked(block, f) ? { ...f, primaryContact: { name: f.primaryContact.name } } : f));
  }

  /** A form that saves back the name alone, as it was sent it, keeps the stored phone and email. */
  private async keepWithheldContact(dto: UpdateFamilyDto, existing: FamilyEntity, tenantId: string): Promise<UpdateFamilyDto> {
    const sent = dto.primaryContact;
    const stored = existing.primaryContact;
    if (!sent || !stored || sent.phone || sent.email || sent.name.trim().toLowerCase() !== stored.name.trim().toLowerCase()) return dto;
    if (!stored.phone && !stored.email) return dto;
    const block = await loadContactBlock(this.dynamoDBClient, tenantId);
    return payerMarked(block, existing) ? { ...dto, primaryContact: stored } : dto;
  }

  /** The rows of the guardian's own children in the family, the asked-for one included. */
  private async ownChildren(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, tenantId: string, studentId: string, siblings: Map<string, Student>,
  ): Promise<Student[]> {
    const asked = await this.dynamoDBClient.getItem<Student>(client, tenantId, EntityKeyBuilder.student(studentId));
    return [...(asked ? [asked] : []), ...siblings.values()];
  }

  async listMembers(
    familyId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<{ items: FamilyMemberDto[] }> {
    this.logger.debug(`listMembers: entry, familyId=${familyId} schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    await this.getActiveFamilyOrThrow(client, context.tenantId, familyId, schoolId);

    const members = await this.dynamoDBClient.query<FamilyMemberEntity>(
      client,
      context.tenantId,
      `FAMILY_MEMBER#${familyId}#`,
    );
    return { items: members.items.map(familyMemberEntityToDto) };
  }

  // ============================================================================
  // Internal helpers
  // ============================================================================

  /**
   * #1625 — what an update does to the payer link. A `payerContactId` links
   * that contact and takes `primaryContact` from it; `null` unlinks and keeps
   * the snapshot as typed. A `primaryContact` alone (a form echoing it back)
   * keeps the link while it still names the payer, and unlinks only when it
   * names a different person (HQ ruling).
   */
  private async payerUpdate(
    client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, existing: FamilyEntity, dto: UpdateFamilyDto,
  ): Promise<{ primaryContact?: FamilyPrimaryContactDto; payerContactId?: string; removePayer?: boolean }> {
    if (dto.payerContactId) {
      const payer = await this.requireContacts().resolvePayer(client, context.tenantId, schoolId, dto.payerContactId);
      return { primaryContact: contactToPrimaryContact(payer), payerContactId: payer.contactId };
    }
    if (dto.payerContactId === null) return { primaryContact: dto.primaryContact, removePayer: !!existing.payerContactId };
    if (dto.primaryContact === undefined || !existing.payerContactId) return { primaryContact: dto.primaryContact };
    if (samePrimaryContact(dto.primaryContact, existing.primaryContact)) return { primaryContact: dto.primaryContact };
    const payer = this.contacts ? await this.contacts.loadContact(client, context.tenantId, existing.payerContactId) : undefined;
    const stillPayer = !!payer && matchesPrimaryContact(dto.primaryContact, payer);
    return { primaryContact: dto.primaryContact, removePayer: !stillPayer };
  }

  /**
   * #1625 — the family row change a new member brings: the child's Contacts
   * joined to `contactIds`, and the payer per `autoPayerFor` when the family
   * has none. Nothing when neither changes.
   */
  private memberContactChange(family: FamilyEntity, guardians: Guardian[] | undefined): {
    update: { UpdateExpression: string; ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> };
    payerContactId?: string;
  } | undefined {
    const known = new Set(family.contactIds ?? []);
    const contactIds = [...new Set([...known, ...(guardians ?? []).map((g) => g.contactId).filter((c): c is string => !!c)])];
    const payer = autoPayerFor(family, guardians);
    if (contactIds.length === known.size && !payer) return undefined;
    const sets = ['contactIds = :contactIds', 'updatedAt = :now', 'version = version + :one'];
    const values: Record<string, unknown> = { ':contactIds': contactIds, ':now': new Date().toISOString(), ':one': 1, ':v': family.version };
    if (payer) {
      sets.push('payerContactId = :payer', 'primaryContact = :primaryContact');
      values[':payer'] = payer.contactId;
      values[':primaryContact'] = fillMissing(family.primaryContact, payer);
    }
    return {
      update: { UpdateExpression: `SET ${sets.join(', ')}`, ConditionExpression: 'version = :v', ExpressionAttributeValues: values },
      payerContactId: payer?.contactId,
    };
  }

  private requireContacts(): ContactsService {
    if (!this.contacts) throw new Error('FamiliesService: ContactsService is not provided');
    return this.contacts;
  }

  /** Family row lookup, 404 on missing or wrong-school (no cross-school leak). */
  private async getFamilyOrThrow(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    familyId: string,
    schoolId: string,
  ): Promise<FamilyEntity> {
    const entity = await this.dynamoDBClient.getItem<FamilyEntity>(
      client,
      tenantId,
      EntityKeyBuilder.family(familyId),
    );
    if (!entity || entity.schoolId !== schoolId) {
      throw new NotFoundException(`Family ${familyId} not found`);
    }
    return entity;
  }

  /** As above, plus deactivated families are excluded from reads (404). */
  private async getActiveFamilyOrThrow(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    familyId: string,
    schoolId: string,
  ): Promise<FamilyEntity> {
    const entity = await this.getFamilyOrThrow(client, tenantId, familyId, schoolId);
    if (!entity.isActive) {
      throw new NotFoundException(`Family ${familyId} not found`);
    }
    return entity;
  }

  /**
   * GSI2 lookup: member rows for a student (gsi2pk = bare studentId,
   * gsi2sk begins_with 'FAMILY#'), hydrated to skip rows whose family is
   * deactivated (stale links of soft-deleted families don't count against
   * the single-family invariant).
   */
  private async findLiveFamilyIdForStudent(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    studentId: string,
  ): Promise<string | null> {
    const family = await this.resolveLiveFamilyFromMemberRows(client, tenantId, studentId);
    return family?.familyId ?? null;
  }

  /** As above, additionally bounded to the given school (view path). */
  private async findLiveFamilyForStudent(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    studentId: string,
    schoolId: string,
  ): Promise<FamilyEntity | null> {
    const family = await this.resolveLiveFamilyFromMemberRows(client, tenantId, studentId);
    if (!family || family.schoolId !== schoolId) return null;
    return family;
  }

  private async resolveLiveFamilyFromMemberRows(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    studentId: string,
  ): Promise<FamilyEntity | null> {
    const memberRows = await this.dynamoDBClient.queryGSI2<FamilyMemberEntity>(
      client,
      studentId,
      'FAMILY#',
      'begins_with',
    );

    for (const row of memberRows.items) {
      const family = await this.dynamoDBClient.getItem<FamilyEntity>(
        client,
        tenantId,
        EntityKeyBuilder.family(row.familyId),
      );
      if (family && family.isActive) {
        return family;
      }
    }
    return null;
  }
}
