/**
 * #1947 — residential life, market-neutral: residences (a hostel, boarding
 * house or dorm), their rooms and beds, and dated residencies of existing
 * students. One live residency per student and one student per bed are held
 * by guard rows written in the same transaction as the residency, so two
 * administrators cannot fill the same bed or house a student twice.
 *
 * Rows (academics table, tenant partition):
 *   RESIDENCE#{school}#{residence}             the residence
 *   RES_ROOM#{school}#{residence}#{room}       a room and its bed labels
 *   RESIDENCY#{school}#{residency}             a dated stay
 *   RES_BED_HOLD#{school}#{residence}#{room}#{BED}   only while a stay is active
 *   RES_STUDENT#{student}                      the student's live stay, tenant-wide
 *   RES_LEAVE#{school}#{leave}                 a leave of absence (residential-leave.service.ts)
 *   RES_LEAVE_OPEN#{school}#{student}          only while the student has an open leave
 *
 * Hostel fees (residential-fees.service.ts): a residence may link a hostel fee;
 * each stay there stores the fee and its billed period, with `feeSync` pending
 * until finance has the period.
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type {
  HostelFeePreviewQueryDto,
  HostelFeePreviewResponseDto,
  CreateResidenceDto,
  EndResidencyDto,
  ListResidenciesQueryDto,
  MoveResidencyDto,
  ResidenceOccupancyResponseDto,
  ResidenceResponseDto,
  ResidencyResponseDto,
  SaveResidenceRoomDto,
  StartResidencyDto,
  UpdateResidenceDto,
} from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { namesAsGuardian } from '../common/record-access';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { ResidentialFeesService, dayBefore, feePeriods, type StayFee } from './residential-fees.service';
import { ResidentialWardensService } from './residential-wardens.service';
import type { Student } from '../common/entities/student.entity';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** Who runs residential life until residence-scoped staff roles exist. */
export const RESIDENTIAL_MANAGERS: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

export type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

export interface ResidenceRow {
  tenantId: string;
  entityKey: string;
  entityType: 'RESIDENCE';
  residenceId: string;
  schoolId: string;
  name: string;
  restrictedTo?: string[];
  notes?: string;
  isActive: boolean;
  hostelFeeStructureId?: string;
  /** Staff who keep this residence (#1947 wardens). */
  wardenStaffIds?: string[];
  /** Counts stays placed here, so a closure racing a placement sees it. */
  placements?: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface ResidenceRoomRow {
  tenantId: string;
  entityKey: string;
  entityType: 'RESIDENCE_ROOM';
  roomId: string;
  residenceId: string;
  schoolId: string;
  name: string;
  beds: string[];
  status: 'available' | 'maintenance';
  floor?: string;
  position?: { side?: 'left' | 'right'; order: number };
  suits?: { gender?: string; gradeLevels?: string[] };
  outOfUse?: { reason: string; until?: string };
  createdAt: string;
  updatedAt: string;
}

type RoomRuleFields = Pick<ResidenceRoomRow, 'floor' | 'position' | 'suits' | 'outOfUse'>;
const ROOM_RULE_KEYS = ['floor', 'position', 'suits', 'outOfUse'] as const;
type RoomRuleWarning = NonNullable<ResidencyResponseDto['warnings']>[number];

/**
 * #2440 — the rules of the room the student does not meet, or cannot be
 * judged on; each one is a warning, never a refusal. Gender is judged like
 * the residence's `restrictedTo`.
 */
export function roomRuleWarnings(room: Pick<ResidenceRoomRow, 'suits'>, student: Pick<Student, 'gender' | 'currentGradeLevel'> | undefined): RoomRuleWarning[] {
  const suits = room.suits;
  if (!suits) return [];
  const out: RoomRuleWarning[] = [];
  if (suits.gender) {
    if (!student?.gender) out.push({ code: 'ROOM_RULE_UNKNOWN', meta: { rule: 'gender' } });
    else if (student.gender !== suits.gender) out.push({ code: 'ROOM_RULE_MISMATCH', meta: { rule: 'gender' } });
  }
  if (suits.gradeLevels?.length) {
    const grade = student?.currentGradeLevel?.trim().toUpperCase();
    if (!grade) out.push({ code: 'ROOM_RULE_UNKNOWN', meta: { rule: 'gradeLevel' } });
    else if (!suits.gradeLevels.some((g) => g.trim().toUpperCase() === grade)) out.push({ code: 'ROOM_RULE_MISMATCH', meta: { rule: 'gradeLevel' } });
  }
  return out;
}

export interface ResidencyRow {
  tenantId: string;
  entityKey: string;
  entityType: 'RESIDENCY';
  residencyId: string;
  schoolId: string;
  studentId: string;
  residenceId: string;
  roomId: string;
  bed: string;
  startDate: string;
  endDate?: string;
  status: 'active' | 'ended';
  reason?: string;
  endReason?: string;
  movedToResidencyId?: string;
  movedFromResidencyId?: string;
  fee?: StayFee;
  feeSync?: 'pending' | 'done';
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export const ResidentialKeys = {
  residence: (schoolId: string, residenceId: string) => `RESIDENCE#${schoolId}#${residenceId}`,
  residencePrefix: (schoolId: string) => `RESIDENCE#${schoolId}#`,
  room: (schoolId: string, residenceId: string, roomId: string) => `RES_ROOM#${schoolId}#${residenceId}#${roomId}`,
  roomPrefix: (schoolId: string, residenceId?: string) => `RES_ROOM#${schoolId}#${residenceId ? `${residenceId}#` : ''}`,
  residency: (schoolId: string, residencyId: string) => `RESIDENCY#${schoolId}#${residencyId}`,
  residencyPrefix: (schoolId: string) => `RESIDENCY#${schoolId}#`,
  bedHold: (schoolId: string, residenceId: string, roomId: string, bed: string) => `RES_BED_HOLD#${schoolId}#${residenceId}#${roomId}#${bed.toUpperCase()}`,
  bedHoldPrefix: (schoolId: string, residenceId?: string) => `RES_BED_HOLD#${schoolId}#${residenceId ? `${residenceId}#` : ''}`,
  studentStay: (studentId: string) => `RES_STUDENT#${studentId}`,
  leave: (schoolId: string, leaveId: string) => `RES_LEAVE#${schoolId}#${leaveId}`,
  leavePrefix: (schoolId: string) => `RES_LEAVE#${schoolId}#`,
  openLeave: (schoolId: string, studentId: string) => `RES_LEAVE_OPEN#${schoolId}#${studentId}`,
  openLeavePrefix: (schoolId: string) => `RES_LEAVE_OPEN#${schoolId}#`,
};

interface BedHoldRow { roomId: string; residenceId: string; bed: string; residencyId: string; studentId: string }

export const failedAt = (error: unknown): number[] => {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (e?.name !== 'TransactionCanceledException') return [];
  return (e.CancellationReasons ?? []).flatMap((r, i) => (r?.Code === 'ConditionalCheckFailed' ? [i] : []));
};

function pickRules(from: Partial<RoomRuleFields>): RoomRuleFields {
  return {
    ...(from.floor !== undefined && { floor: from.floor }),
    ...(from.position !== undefined && { position: from.position }),
    ...(from.suits !== undefined && { suits: from.suits }),
    ...(from.outOfUse !== undefined && { outOfUse: from.outOfUse }),
  };
}

/** A save's rule fields over the room's: null clears, left out keeps. Saving the room as available ends an out-of-use note it does not repeat. */
function mergeRules(current: Partial<RoomRuleFields>, dto: SaveResidenceRoomDto): RoomRuleFields {
  const next: Record<string, unknown> = { ...pickRules(current) };
  for (const k of ROOM_RULE_KEYS) {
    if (dto[k] === null) delete next[k];
    else if (dto[k] !== undefined) next[k] = dto[k];
  }
  if (dto.status === 'available' && dto.outOfUse === undefined) delete next.outOfUse;
  return next as RoomRuleFields;
}

function withWarnings(r: ResidencyResponseDto, warnings: RoomRuleWarning[]): ResidencyResponseDto {
  return warnings.length ? { ...r, warnings } : r;
}

function toResidency(r: ResidencyRow): ResidencyResponseDto {
  return {
    residencyId: r.residencyId, schoolId: r.schoolId, studentId: r.studentId, residenceId: r.residenceId, roomId: r.roomId,
    bed: r.bed, startDate: r.startDate, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt,
    ...(r.endDate && { endDate: r.endDate }),
    ...(r.reason && { reason: r.reason }),
    ...(r.endReason && { endReason: r.endReason }),
    ...(r.movedToResidencyId && { movedToResidencyId: r.movedToResidencyId }),
    ...(r.movedFromResidencyId && { movedFromResidencyId: r.movedFromResidencyId }),
    ...(r.fee && {
      fee: {
        feeStructureId: r.fee.feeStructureId, from: r.fee.from, sync: r.feeSync ?? 'pending',
        ...(r.fee.to && { to: r.fee.to }),
        ...(r.fee.handedOn && { handedOn: true }),
      },
    }),
  };
}

@Injectable()
export class ResidentialService {
  private readonly logger = new Logger(ResidentialService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly fees: ResidentialFeesService,
    private readonly wardens: ResidentialWardensService,
  ) {}

  // ── residences and rooms ────────────────────────────────────────────

  async listResidences(schoolId: string, context: RequestContext): Promise<ResidenceResponseDto[]> {
    const { client, wardenOf } = await this.access(schoolId, context);
    const [residences, rooms, holds] = await Promise.all([
      this.all<ResidenceRow>(client, ResidentialKeys.residencePrefix(schoolId), context),
      this.all<ResidenceRoomRow>(client, ResidentialKeys.roomPrefix(schoolId), context),
      this.all<BedHoldRow>(client, ResidentialKeys.bedHoldPrefix(schoolId), context),
    ]);
    return residences
      .filter((r) => !wardenOf || wardenOf.has(r.residenceId))
      .map((r) => this.toResidence(r, rooms.filter((m) => m.residenceId === r.residenceId), holds.filter((h) => h.residenceId === r.residenceId)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async createResidence(schoolId: string, dto: CreateResidenceDto, context: RequestContext): Promise<ResidenceResponseDto> {
    const client = await this.gate(schoolId, context);
    if (dto.hostelFeeStructureId) await this.checkFee(schoolId, dto.hostelFeeStructureId, context);
    if (dto.wardenStaffIds?.length) await this.wardens.checkStaff(schoolId, dto.wardenStaffIds, context);
    const now = new Date().toISOString();
    const residenceId = randomUUID();
    const row: ResidenceRow = {
      tenantId: context.tenantId, entityKey: ResidentialKeys.residence(schoolId, residenceId), entityType: 'RESIDENCE',
      residenceId, schoolId, name: dto.name, isActive: true, createdAt: now, updatedAt: now, createdBy: context.userId, updatedBy: context.userId,
      ...(dto.restrictedTo && { restrictedTo: [...new Set(dto.restrictedTo)] }),
      ...(dto.notes && { notes: dto.notes }),
      ...(dto.hostelFeeStructureId && { hostelFeeStructureId: dto.hostelFeeStructureId }),
      ...(dto.wardenStaffIds?.length && { wardenStaffIds: dto.wardenStaffIds }),
    };
    await this.audit.commit(client, context, [
      { Put: { TableName: this.table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
    ], [{
      schoolId, action: 'RESIDENCE_CREATED', target: { type: 'residence', id: residenceId },
      after: { name: row.name, restrictedTo: row.restrictedTo, hostelFeeStructureId: row.hostelFeeStructureId, wardenStaffIds: row.wardenStaffIds },
    }]);
    return this.toResidence(row, [], []);
  }

  async updateResidence(schoolId: string, residenceId: string, dto: UpdateResidenceDto, context: RequestContext): Promise<ResidenceResponseDto> {
    const client = await this.gate(schoolId, context);
    const current = await this.residence(client, schoolId, residenceId, context, { includeClosed: true });
    const holds = await this.all<BedHoldRow>(client, ResidentialKeys.bedHoldPrefix(schoolId, residenceId), context);
    if (dto.isActive === false && holds.length) {
      throw new ConflictException({ code: 'RESIDENCE_OCCUPIED', message: 'End or move every stay before closing the residence', meta: { occupied: holds.length } });
    }
    const next: ResidenceRow = {
      ...current,
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
      ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      updatedAt: new Date().toISOString(),
      updatedBy: context.userId,
    };
    if (dto.restrictedTo !== undefined) {
      if (dto.restrictedTo.length) next.restrictedTo = [...new Set(dto.restrictedTo)];
      else delete next.restrictedTo;
    }
    if (dto.hostelFeeStructureId === null) delete next.hostelFeeStructureId;
    else if (dto.hostelFeeStructureId !== undefined && dto.hostelFeeStructureId !== current.hostelFeeStructureId) {
      await this.checkFee(schoolId, dto.hostelFeeStructureId, context);
      next.hostelFeeStructureId = dto.hostelFeeStructureId;
    }
    if (dto.wardenStaffIds !== undefined) {
      const added = dto.wardenStaffIds.filter((id) => !current.wardenStaffIds?.includes(id));
      if (added.length) await this.wardens.checkStaff(schoolId, added, context);
      if (dto.wardenStaffIds.length) next.wardenStaffIds = dto.wardenStaffIds;
      else delete next.wardenStaffIds;
    }
    const placed = current.placements === undefined
      ? { ConditionExpression: 'updatedAt = :was AND attribute_not_exists(#p)', ExpressionAttributeValues: { ':was': current.updatedAt } }
      : { ConditionExpression: 'updatedAt = :was AND #p = :seen', ExpressionAttributeValues: { ':was': current.updatedAt, ':seen': current.placements } };
    await this.audit.commit(client, context, [
      { Put: { TableName: this.table, Item: next, ...placed, ExpressionAttributeNames: { '#p': 'placements' } } },
    ], [{
      schoolId, action: 'RESIDENCE_UPDATED', target: { type: 'residence', id: residenceId },
      before: { name: current.name, restrictedTo: current.restrictedTo, isActive: current.isActive, hostelFeeStructureId: current.hostelFeeStructureId, wardenStaffIds: current.wardenStaffIds },
      after: { name: next.name, restrictedTo: next.restrictedTo, isActive: next.isActive, hostelFeeStructureId: next.hostelFeeStructureId, wardenStaffIds: next.wardenStaffIds },
    }]).catch((e) => { throw failedAt(e).includes(0) ? this.changedMeanwhile() : e; });
    const rooms = await this.all<ResidenceRoomRow>(client, ResidentialKeys.roomPrefix(schoolId, residenceId), context);
    return this.toResidence(next, rooms, holds);
  }

  /** Creates or replaces a room. A bed with someone in it cannot be removed. */
  async saveRoom(schoolId: string, residenceId: string, roomId: string, dto: SaveResidenceRoomDto, context: RequestContext): Promise<ResidenceOccupancyResponseDto['rooms'][number]> {
    const client = await this.gate(schoolId, context);
    const rulesOn = await academicFlagOn('acadResidenceRoomRules', context.tenantId);
    if (!rulesOn && ROOM_RULE_KEYS.some((k) => dto[k] !== undefined)) {
      throw new ConflictException({ code: 'RESIDENCE_ROOM_RULES_DISABLED', message: 'Room places, rules and out-of-use notes are not turned on for this tenant', meta: { flag: 'acadResidenceRoomRules' } });
    }
    await this.residence(client, schoolId, residenceId, context);
    const key = ResidentialKeys.room(schoolId, residenceId, roomId);
    const [current, holds] = await Promise.all([
      this.dynamoDb.getItem<ResidenceRoomRow>(client, context.tenantId, key),
      this.all<BedHoldRow>(client, ResidentialKeys.bedHoldPrefix(schoolId, residenceId), context),
    ]);
    const beds = dto.beds.map((b) => b.trim());
    const kept = new Set(beds.map((b) => b.toUpperCase()));
    const taken = holds.filter((h) => h.roomId === roomId && !kept.has(h.bed.toUpperCase()));
    if (taken.length) {
      throw new ConflictException({ code: 'BED_OCCUPIED', message: 'Move or end the stays in these beds before removing them', meta: { beds: taken.map((h) => h.bed) } });
    }
    const removed = (current?.beds ?? []).filter((b) => !kept.has(b.toUpperCase()));
    const now = new Date().toISOString();
    // With the switch off a save keeps whatever rules the room already has, so turning it off loses nothing.
    const rules: RoomRuleFields = rulesOn ? mergeRules(current ?? {}, dto) : pickRules(current ?? {});
    const row: ResidenceRoomRow = {
      tenantId: context.tenantId, entityKey: key, entityType: 'RESIDENCE_ROOM', roomId, residenceId, schoolId,
      name: dto.name, beds, status: rulesOn && rules.outOfUse ? 'maintenance' : dto.status, createdAt: current?.createdAt ?? now, updatedAt: now,
      ...rules,
    };
    await this.audit.commit(client, context, [
      {
        Put: {
          TableName: this.table, Item: row,
          ...(current
            ? { ConditionExpression: 'updatedAt = :was', ExpressionAttributeValues: { ':was': current.updatedAt } }
            : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
        },
      },
      ...removed.map((bed) => ({
        ConditionCheck: {
          TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.bedHold(schoolId, residenceId, roomId, bed) },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      })),
    ], [{
      schoolId, action: 'RESIDENCE_ROOM_SAVED', target: { type: 'residence', id: residenceId },
      before: current ? { roomId, name: current.name, beds: current.beds, status: current.status, ...pickRules(current) } : undefined,
      after: { roomId, name: row.name, beds: row.beds, status: row.status, ...rules },
    }]).catch((e) => {
      const at = failedAt(e);
      const held = at.filter((i) => i > 0 && i <= removed.length).map((i) => removed[i - 1]);
      if (held.length) throw new ConflictException({ code: 'BED_OCCUPIED', message: 'Someone was just placed in a bed being removed; reload and try again', meta: { beds: held } });
      throw at.includes(0) ? this.changedMeanwhile() : e;
    });
    return this.roomView(row, holds, new Map(), rulesOn);
  }

  async occupancy(schoolId: string, residenceId: string, context: RequestContext): Promise<ResidenceOccupancyResponseDto> {
    const client = this.keeps(await this.access(schoolId, context), residenceId);
    const residence = await this.residence(client, schoolId, residenceId, context, { includeClosed: true });
    const [rooms, holds] = await Promise.all([
      this.all<ResidenceRoomRow>(client, ResidentialKeys.roomPrefix(schoolId, residenceId), context),
      this.all<BedHoldRow>(client, ResidentialKeys.bedHoldPrefix(schoolId, residenceId), context),
    ]);
    const [names, rulesOn] = await Promise.all([
      this.studentNames(client, holds.map((h) => h.studentId), context),
      academicFlagOn('acadResidenceRoomRules', context.tenantId),
    ]);
    return {
      residence: this.toResidence(residence, rooms, holds),
      rooms: rooms.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).map((r) => this.roomView(r, holds, names, rulesOn)),
    };
  }

  // ── residencies ─────────────────────────────────────────────────────

  async listResidencies(schoolId: string, query: ListResidenciesQueryDto, context: RequestContext): Promise<ResidencyResponseDto[]> {
    const { client, wardenOf } = await this.access(schoolId, context);
    return (await this.all<ResidencyRow>(client, ResidentialKeys.residencyPrefix(schoolId), context))
      .filter((r) => (!wardenOf || wardenOf.has(r.residenceId)) && (query.status === 'all' || r.status === query.status)
        && (!query.studentId || r.studentId === query.studentId)
        && (!query.residenceId || r.residenceId === query.residenceId)
        && (!query.feeSync || (!!r.fee && r.feeSync === 'pending')))
      .sort((a, b) => b.startDate.localeCompare(a.startDate) || b.createdAt.localeCompare(a.createdAt))
      .map(toResidency);
  }

  /**
   * #2391 — a boarder's hostel fee for one billing period, as the invoice would bill it.
   * A warden asks only about a student who has stayed in a residence they keep.
   */
  async hostelFeePreview(schoolId: string, studentId: string, query: HostelFeePreviewQueryDto, context: RequestContext): Promise<HostelFeePreviewResponseDto> {
    const access = await this.access(schoolId, context);
    if (!(await academicFlagOn('acadHostelFees', context.tenantId))) {
      throw new ConflictException({ code: 'HOSTEL_FEES_DISABLED', message: 'Hostel fees are not turned on for this tenant', meta: { flag: 'acadHostelFees' } });
    }
    if (access.wardenOf) {
      const wardenOf = access.wardenOf;
      const stays = (await this.all<ResidencyRow>(access.client, ResidentialKeys.residencyPrefix(schoolId), context)).filter((r) => r.studentId === studentId);
      if (!stays.some((r) => wardenOf.has(r.residenceId))) {
        throw new ForbiddenException({ code: 'NOT_YOUR_RESIDENCE', message: 'Wardens work only in the residences they keep' });
      }
    }
    return this.fees.preview(schoolId, studentId, query, context);
  }

  async start(schoolId: string, dto: StartResidencyDto, context: RequestContext): Promise<ResidencyResponseDto> {
    const access = await this.headAccess(schoolId, context);
    const client = this.keeps(access, dto.residenceId);
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(dto.studentId));
    if (!student || student.gsi1pk !== GSIKeyBuilder.schoolScope(context.tenantId, schoolId) || student.mergedIntoStudentId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: `Student ${dto.studentId} not found at the school` });
    }
    if (access.wardenOf) this.refuseOwnChild(student, context);
    const { bed, unchanged, residence, warnings } = await this.checkBed(client, schoolId, dto, student, context);
    const now = new Date().toISOString();
    const row = this.newStay(schoolId, dto.studentId, { ...dto, bed }, dto.startDate, now, context, { reason: dto.reason });
    if (residence.hostelFeeStructureId) Object.assign(row, { fee: { feeStructureId: residence.hostelFeeStructureId, from: dto.startDate }, feeSync: 'pending' });
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        this.holdPut(row),
        this.stayPut(row),
        ...unchanged,
        this.markStudent(dto.studentId, 'boarder', now, context),
      ], [{
        schoolId, action: 'RESIDENCY_STARTED', target: { type: 'student', id: dto.studentId },
        after: { residencyId: row.residencyId, residenceId: row.residenceId, roomId: row.roomId, bed: row.bed, startDate: row.startDate, fee: row.fee },
      }]);
    } catch (e) {
      const at = failedAt(e);
      if (at.includes(1)) throw this.bedTaken(bed);
      if (at.includes(2)) throw this.alreadyResident();
      if (at.length) throw this.changedMeanwhile();
      throw e;
    }
    const [sent] = await this.pushFees(client, schoolId, [row], context);
    return withWarnings(toResidency(sent), warnings);
  }

  /** Ends the stay on `date` and starts one in the new bed from `date`, in one transaction. */
  async move(schoolId: string, residencyId: string, dto: MoveResidencyDto, context: RequestContext): Promise<ResidencyResponseDto> {
    const client = await this.gate(schoolId, context);
    const current = await this.activeStay(client, schoolId, residencyId, context);
    if (dto.date < current.startDate) {
      throw new BadRequestException({ code: 'MOVE_BEFORE_START', message: 'A move cannot be dated before the stay began', meta: { startDate: current.startDate } });
    }
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(current.studentId));
    const { bed, unchanged, residence, warnings } = await this.checkBed(client, schoolId, dto, student ?? undefined, context);
    if (dto.residenceId === current.residenceId && dto.roomId === current.roomId && bed.toUpperCase() === current.bed.toUpperCase()) {
      throw new BadRequestException({ code: 'SAME_BED', message: 'The student is already in this bed' });
    }
    const now = new Date().toISOString();
    const next = this.newStay(schoolId, current.studentId, { ...dto, bed }, dto.date, now, context, { reason: dto.reason, movedFromResidencyId: current.residencyId });
    const nextFee = residence.hostelFeeStructureId;
    let endedFee: { fee: StayFee; feeSync: 'pending' | 'done' } | undefined;
    if (current.fee && nextFee === current.fee.feeStructureId) {
      endedFee = { fee: { ...current.fee, handedOn: true }, feeSync: 'done' };
      Object.assign(next, { fee: { feeStructureId: nextFee, from: current.fee.from }, feeSync: current.feeSync ?? 'pending' });
    } else {
      if (current.fee) endedFee = { fee: { ...current.fee, to: dayBefore(dto.date) }, feeSync: 'pending' };
      if (nextFee) Object.assign(next, { fee: { feeStructureId: nextFee, from: dto.date }, feeSync: 'pending' });
    }
    const openLeave = await this.dynamoDb.getItem<{ leaveId: string }>(client, context.tenantId, ResidentialKeys.openLeave(schoolId, current.studentId));
    try {
      await this.audit.commit(client, context, [
        this.endUpdate(current, dto.date, 'moved', now, context, next.residencyId, endedFee),
        { Delete: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.bedHold(schoolId, current.residenceId, current.roomId, current.bed) }, ConditionExpression: 'residencyId = :id', ExpressionAttributeValues: { ':id': current.residencyId } } },
        { Put: { TableName: this.table, Item: next, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        this.holdPut(next),
        {
          Update: {
            TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.studentStay(current.studentId) },
            UpdateExpression: 'SET residencyId = :next, schoolId = :school, updatedAt = :now', ConditionExpression: 'residencyId = :was',
            ExpressionAttributeValues: { ':next': next.residencyId, ':school': schoolId, ':now': now, ':was': current.residencyId },
          },
        },
        ...unchanged,
        openLeave
          ? {
            Update: {
              TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.leave(schoolId, openLeave.leaveId) },
              UpdateExpression: 'SET residencyId = :next, residenceId = :res, updatedAt = :now',
              ConditionExpression: 'residencyId = :was',
              ExpressionAttributeValues: { ':next': next.residencyId, ':res': next.residenceId, ':now': now, ':was': current.residencyId },
            },
          }
          : { ConditionCheck: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.openLeave(schoolId, current.studentId) }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ], [{
        schoolId, action: 'RESIDENCY_MOVED', target: { type: 'student', id: current.studentId },
        before: { residencyId: current.residencyId, residenceId: current.residenceId, roomId: current.roomId, bed: current.bed },
        after: { residencyId: next.residencyId, residenceId: next.residenceId, roomId: next.roomId, bed: next.bed, date: dto.date, fee: next.fee },
        ...(dto.reason && { reason: dto.reason }),
      }]);
    } catch (e) {
      const at = failedAt(e);
      if (at.includes(3)) throw this.bedTaken(bed);
      if (at.length) throw this.changedMeanwhile();
      throw e;
    }
    const ended: ResidencyRow = {
      ...current, status: 'ended', endDate: dto.date, endReason: 'moved', movedToResidencyId: next.residencyId, updatedAt: now, updatedBy: context.userId, ...endedFee,
    };
    const [, moved] = await this.pushFees(client, schoolId, [ended, next], context);
    return withWarnings(toResidency(moved), warnings);
  }

  async end(schoolId: string, residencyId: string, dto: EndResidencyDto, context: RequestContext): Promise<ResidencyResponseDto> {
    const client = await this.gate(schoolId, context);
    const current = await this.activeStay(client, schoolId, residencyId, context);
    if (dto.endDate < current.startDate) {
      throw new BadRequestException({ code: 'END_BEFORE_START', message: 'A stay cannot end before it began', meta: { startDate: current.startDate } });
    }
    const now = new Date().toISOString();
    const endedFee = current.fee ? { fee: { ...current.fee, to: dto.endDate }, feeSync: 'pending' as const } : undefined;
    try {
      await this.audit.commit(client, context, [
        this.endUpdate(current, dto.endDate, dto.reason ?? 'ended', now, context, undefined, endedFee),
        { Delete: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.bedHold(schoolId, current.residenceId, current.roomId, current.bed) }, ConditionExpression: 'residencyId = :id', ExpressionAttributeValues: { ':id': current.residencyId } } },
        { Delete: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.studentStay(current.studentId) }, ConditionExpression: 'residencyId = :id', ExpressionAttributeValues: { ':id': current.residencyId } } },
        { ConditionCheck: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.openLeave(schoolId, current.studentId) }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        this.markStudent(current.studentId, 'day_scholar', now, context),
      ], [{
        schoolId, action: 'RESIDENCY_ENDED', target: { type: 'student', id: current.studentId },
        before: { residencyId: current.residencyId, residenceId: current.residenceId, roomId: current.roomId, bed: current.bed },
        after: { endDate: dto.endDate },
        ...(dto.reason && { reason: dto.reason }),
      }]);
    } catch (e) {
      const at = failedAt(e);
      if (at.includes(3)) throw new ConflictException({ code: 'RESIDENTIAL_LEAVE_OPEN', message: 'The student has an open leave of absence; close it before ending the stay' });
      if (at.length) throw this.changedMeanwhile();
      throw e;
    }
    const [ended] = await this.pushFees(client, schoolId, [{
      ...current, status: 'ended', endDate: dto.endDate, endReason: dto.reason ?? 'ended', updatedAt: now, updatedBy: context.userId, ...endedFee,
    }], context);
    return toResidency(ended);
  }

  /** Resends a stay's billing period that has not reached finance. */
  async resendFee(schoolId: string, residencyId: string, context: RequestContext): Promise<ResidencyResponseDto> {
    const client = await this.gate(schoolId, context);
    const row = await this.dynamoDb.getItem<ResidencyRow>(client, context.tenantId, ResidentialKeys.residency(schoolId, residencyId));
    if (!row) throw new NotFoundException({ code: 'RESIDENCY_NOT_FOUND', message: `Residency ${residencyId} not found at the school` });
    const [sent] = await this.pushFees(client, schoolId, [row], context);
    return toResidency(sent);
  }

  // ── helpers ─────────────────────────────────────────────────────────

  private get table(): string {
    return this.dynamoDb.getTableName();
  }

  /** Flag, then a residential manager with whole-school access. */
  async gate(schoolId: string, context: RequestContext): Promise<Client> {
    if (!(await academicFlagOn('acadResidential', context.tenantId))) {
      throw new ConflictException({ code: 'RESIDENTIAL_DISABLED', message: 'Residential life is not turned on for this tenant', meta: { flag: 'acadResidential' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!scope.role || !RESIDENTIAL_MANAGERS.has(scope.role)) {
      throw new ForbiddenException({ code: 'RESIDENTIAL_FORBIDDEN', message: 'Only the school administration manages residential life' });
    }
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'SCHOOL_SCOPE_REQUIRED', message: 'Residential life needs whole-school access' });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  /** A residence head never acts on their own child: that stays with the administration. */
  refuseOwnChild(student: Pick<Student, 'guardians'> | null, context: RequestContext): void {
    if (namesAsGuardian(student, context.userId)) {
      throw new ForbiddenException({ code: 'RESIDENTIAL_OWN_CHILD', message: 'Someone else must do this for your own child' });
    }
  }

  /**
   * `access` for what a residence head does with acadWardenDecides on: decide a
   * pass and give a bed. These write, so an archived school is refused here; the
   * warden grant skips the permission check that would have said so.
   */
  async headAccess(schoolId: string, context: RequestContext): Promise<{ client: Client; wardenOf: Set<string> | null }> {
    const access = await this.access(schoolId, context);
    if (!access.wardenOf) return access;
    if (!(await academicFlagOn('acadWardenDecides', context.tenantId))) {
      throw new ForbiddenException({ code: 'RESIDENTIAL_FORBIDDEN', message: 'Only the school administration manages residential life' });
    }
    await this.wardens.refuseArchived(context, schoolId);
    return access;
  }

  /**
   * The gate for what wardens may also do: a residential manager (wardenOf null) or, under `acadWardens`,
   * a warden with the residences they keep. Anyone else gets the manager gate's refusal.
   */
  async access(schoolId: string, context: RequestContext): Promise<{ client: Client; wardenOf: Set<string> | null }> {
    try {
      return { client: await this.gate(schoolId, context), wardenOf: null };
    } catch (e) {
      if (!(e instanceof ForbiddenException)) throw e;
      const wardenOf = await this.wardens.wardenOf(context, schoolId);
      if (!wardenOf.size) throw e;
      return { client: await this.dynamoDb.getClient(context.tenantId, context.jwtToken), wardenOf };
    }
  }

  /** The client, once the caller manages residential life or keeps this residence. */
  keeps(access: { client: Client; wardenOf: Set<string> | null }, residenceId: string): Client {
    if (access.wardenOf && !access.wardenOf.has(residenceId)) {
      throw new ForbiddenException({ code: 'NOT_YOUR_RESIDENCE', message: 'Wardens work only in the residences they keep' });
    }
    return access.client;
  }

  async all<T>(client: Client, prefix: string, context: RequestContext): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private async residence(client: Client, schoolId: string, residenceId: string, context: RequestContext, opts: { includeClosed?: boolean } = {}): Promise<ResidenceRow> {
    const row = await this.dynamoDb.getItem<ResidenceRow>(client, context.tenantId, ResidentialKeys.residence(schoolId, residenceId));
    if (!row || (!opts.includeClosed && !row.isActive)) {
      throw new NotFoundException({ code: 'RESIDENCE_NOT_FOUND', message: `Residence ${residenceId} not found at the school` });
    }
    return row;
  }

  /**
   * The bed exists in an open room of an open residence that admits the student. Returns the bed as the room spells it,
   * plus condition checks that keep the room and residence as read, so a room edit or a closure racing this write wins cleanly.
   */
  private async checkBed(
    client: Client, schoolId: string, place: { residenceId: string; roomId: string; bed: string }, student: Student | undefined, context: RequestContext,
  ): Promise<{ bed: string; unchanged: TransactItem[]; residence: ResidenceRow; warnings: RoomRuleWarning[] }> {
    const residence = await this.residence(client, schoolId, place.residenceId, context);
    if (residence.restrictedTo?.length && !(student?.gender && residence.restrictedTo.includes(student.gender))) {
      throw new ConflictException({ code: 'RESIDENCE_RESTRICTED', message: 'This residence does not admit this student', meta: { restrictedTo: residence.restrictedTo } });
    }
    const room = await this.dynamoDb.getItem<ResidenceRoomRow>(client, context.tenantId, ResidentialKeys.room(schoolId, place.residenceId, place.roomId));
    if (!room) throw new NotFoundException({ code: 'ROOM_NOT_FOUND', message: `Room ${place.roomId} not found in the residence` });
    const rulesOn = await academicFlagOn('acadResidenceRoomRules', context.tenantId);
    if (room.status !== 'available') {
      if (rulesOn && room.outOfUse) {
        throw new ConflictException({ code: 'ROOM_OUT_OF_USE', message: 'The room is out of use', meta: { reason: room.outOfUse.reason, ...(room.outOfUse.until && { until: room.outOfUse.until }) } });
      }
      throw new ConflictException({ code: 'ROOM_UNAVAILABLE', message: 'The room is under maintenance' });
    }
    const bed = room.beds.find((b) => b.toUpperCase() === place.bed.trim().toUpperCase());
    if (!bed) throw new NotFoundException({ code: 'BED_NOT_FOUND', message: `Bed ${place.bed} is not in room ${room.name}`, meta: { beds: room.beds } });
    return {
      bed,
      residence,
      warnings: rulesOn ? roomRuleWarnings(room, student) : [],
      unchanged: [
        { ConditionCheck: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: room.entityKey }, ConditionExpression: 'updatedAt = :was', ExpressionAttributeValues: { ':was': room.updatedAt } } },
        {
          Update: {
            TableName: this.table, Key: { tenantId: context.tenantId, entityKey: residence.entityKey },
            UpdateExpression: 'ADD #p :one', ConditionExpression: 'updatedAt = :was',
            ExpressionAttributeNames: { '#p': 'placements' }, ExpressionAttributeValues: { ':was': residence.updatedAt, ':one': 1 },
          },
        },
      ],
    };
  }

  private async activeStay(client: Client, schoolId: string, residencyId: string, context: RequestContext): Promise<ResidencyRow> {
    const row = await this.dynamoDb.getItem<ResidencyRow>(client, context.tenantId, ResidentialKeys.residency(schoolId, residencyId));
    if (!row) throw new NotFoundException({ code: 'RESIDENCY_NOT_FOUND', message: `Residency ${residencyId} not found at the school` });
    if (row.status !== 'active') throw new ConflictException({ code: 'RESIDENCY_ENDED', message: 'This stay has already ended' });
    return row;
  }

  private newStay(
    schoolId: string, studentId: string, place: { residenceId: string; roomId: string; bed: string }, startDate: string, now: string, context: RequestContext,
    extra: { reason?: string; movedFromResidencyId?: string },
  ): ResidencyRow {
    const residencyId = randomUUID();
    return {
      tenantId: context.tenantId, entityKey: ResidentialKeys.residency(schoolId, residencyId), entityType: 'RESIDENCY',
      residencyId, schoolId, studentId, residenceId: place.residenceId, roomId: place.roomId, bed: place.bed, startDate,
      status: 'active', createdAt: now, updatedAt: now, createdBy: context.userId, updatedBy: context.userId,
      ...(extra.reason && { reason: extra.reason }),
      ...(extra.movedFromResidencyId && { movedFromResidencyId: extra.movedFromResidencyId }),
    };
  }

  private holdPut(row: ResidencyRow) {
    return {
      Put: {
        TableName: this.table,
        Item: {
          tenantId: row.tenantId, entityKey: ResidentialKeys.bedHold(row.schoolId, row.residenceId, row.roomId, row.bed), entityType: 'RESIDENCE_BED_HOLD',
          schoolId: row.schoolId, residenceId: row.residenceId, roomId: row.roomId, bed: row.bed, residencyId: row.residencyId, studentId: row.studentId,
        },
        ConditionExpression: 'attribute_not_exists(entityKey)',
      },
    };
  }

  private stayPut(row: ResidencyRow) {
    return {
      Put: {
        TableName: this.table,
        Item: { tenantId: row.tenantId, entityKey: ResidentialKeys.studentStay(row.studentId), entityType: 'RESIDENCE_STUDENT_STAY', studentId: row.studentId, schoolId: row.schoolId, residencyId: row.residencyId, updatedAt: row.createdAt },
        ConditionExpression: 'attribute_not_exists(entityKey)',
      },
    };
  }

  /** Keeps the student's own boarder or day-scholar field in step with the stay, bumping its version like any student write. */
  private markStudent(studentId: string, residency: 'boarder' | 'day_scholar', now: string, context: RequestContext) {
    return {
      Update: {
        TableName: this.table,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
        UpdateExpression: 'SET residency = :r, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
        ConditionExpression: 'attribute_exists(entityKey)',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':r': residency, ':now': now, ':by': context.userId, ':zero': 0, ':inc': 1 },
      },
    };
  }

  private endUpdate(
    current: ResidencyRow, endDate: string, endReason: string, now: string, context: RequestContext, movedTo?: string,
    fee?: { fee: StayFee; feeSync: 'pending' | 'done' },
  ) {
    return {
      Update: {
        TableName: this.table,
        Key: { tenantId: context.tenantId, entityKey: current.entityKey },
        UpdateExpression: `SET #s = :ended, endDate = :end, endReason = :why, updatedAt = :now, updatedBy = :by${movedTo ? ', movedToResidencyId = :to' : ''}${fee ? ', fee = :fee, feeSync = :sync' : ''}`,
        ConditionExpression: '#s = :active',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':ended': 'ended', ':active': 'active', ':end': endDate, ':why': endReason, ':now': now, ':by': context.userId,
          ...(movedTo && { ':to': movedTo }),
          ...(fee && { ':fee': fee.fee, ':sync': fee.feeSync }),
        },
      },
    };
  }

  /** The residence may link a hostel fee only with acadHostelFees on, and only one finance confirms. */
  private async checkFee(schoolId: string, feeStructureId: string, context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadHostelFees', context.tenantId))) {
      throw new ConflictException({ code: 'HOSTEL_FEES_DISABLED', message: 'Hostel fees are not turned on for this tenant', meta: { flag: 'acadHostelFees' } });
    }
    await this.fees.check(schoolId, feeStructureId, context);
  }

  /**
   * Sends the billing period of every pending stay given and marks each sent one done,
   * unless the stay changed since it was read (then it stays pending for the next send).
   */
  private async pushFees(client: Client, schoolId: string, rows: ResidencyRow[], context: RequestContext): Promise<ResidencyRow[]> {
    const pending = rows.filter((r) => r.fee && r.feeSync === 'pending');
    if (!pending.length) return rows;
    if (!(await this.fees.send(schoolId, pending.flatMap(feePeriods), context))) return rows;
    const done = new Set<string>();
    await Promise.all(pending.map(async (r) => {
      try {
        await this.dynamoDb.updateItem(client, context.tenantId, r.entityKey, 'SET feeSync = :done', { ':done': 'done', ':was': r.updatedAt }, 'updatedAt = :was');
        done.add(r.residencyId);
      } catch (e) {
        if ((e as { name?: string })?.name !== 'ConditionalCheckFailedException') throw e;
      }
    }));
    return rows.map((r) => (done.has(r.residencyId) ? { ...r, feeSync: 'done' as const } : r));
  }

  async studentNames(client: Client, ids: string[], context: RequestContext): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const students = await this.dynamoDb.batchGetItems<Student>(client, [...new Set(ids)].map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    return new Map(students.map((s) => [s.studentId, [s.firstName, s.middleName, s.lastName].map((p) => p?.trim()).filter(Boolean).join(' ')]));
  }

  private roomView(room: ResidenceRoomRow, holds: BedHoldRow[], names: Map<string, string>, rulesOn: boolean): ResidenceOccupancyResponseDto['rooms'][number] {
    const held = new Map(holds.filter((h) => h.roomId === room.roomId).map((h) => [h.bed.toUpperCase(), h]));
    return {
      roomId: room.roomId, residenceId: room.residenceId, name: room.name, status: room.status,
      ...(rulesOn && (pickRules(room) as Pick<ResidenceOccupancyResponseDto['rooms'][number], 'floor' | 'position' | 'suits' | 'outOfUse'>)),
      beds: room.beds.map((bed) => {
        const h = held.get(bed.toUpperCase());
        const name = h && names.get(h.studentId);
        return { bed, ...(h && { residencyId: h.residencyId, studentId: h.studentId }), ...(name && { studentName: name }) };
      }),
    };
  }

  private toResidence(r: ResidenceRow, rooms: ResidenceRoomRow[], holds: BedHoldRow[]): ResidenceResponseDto {
    return {
      residenceId: r.residenceId, schoolId: r.schoolId, name: r.name, isActive: r.isActive,
      rooms: rooms.length, beds: rooms.reduce((n, m) => n + m.beds.length, 0), occupied: holds.length,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
      ...(r.hostelFeeStructureId && { hostelFeeStructureId: r.hostelFeeStructureId }),
      ...(r.restrictedTo?.length && { restrictedTo: r.restrictedTo as ResidenceResponseDto['restrictedTo'] }),
      ...(r.notes && { notes: r.notes }),
      ...(r.wardenStaffIds?.length && { wardenStaffIds: r.wardenStaffIds }),
    };
  }

  private bedTaken(bed: string) {
    return new ConflictException({ code: 'BED_TAKEN', message: `Bed ${bed} already has someone in it`, meta: { bed } });
  }

  private alreadyResident() {
    return new ConflictException({ code: 'STUDENT_ALREADY_RESIDENT', message: 'The student already has a live stay; move it or end it first' });
  }

  private changedMeanwhile() {
    return new ConflictException({ code: 'RESIDENTIAL_CHANGED', message: 'Someone changed this at the same time; reload and try again' });
  }
}
