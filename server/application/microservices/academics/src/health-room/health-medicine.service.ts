import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { RequestContext } from '../common/entities/base.entity';
import { HealthRoomService, type Caller, type StudentRow } from './health-room.service';
import type {
  CreateFamilyMedicineOrderInput, CreateMedicineOrderInput, EndMedicineOrderInput, FamilyMedicine, GiveDoseInput, GivenDose,
  MedicineDue, MedicineOrder, VoidDoseInput, HealthDayQuery,
} from './health-room.dto';

const MAX_DAYS = 366;

export const MedicineKeys = {
  order: (schoolId: string, studentId: string, orderId: string) => `HEALTH_ORDER#${schoolId}#${studentId}#${orderId}`,
  orderPrefix: (schoolId: string, studentId?: string) => `HEALTH_ORDER#${schoolId}#${studentId ? `${studentId}#` : ''}`,
  dose: (schoolId: string, orderId: string, date: string, doseId: string) => `HEALTH_DOSE#${schoolId}#${orderId}#${date}#${doseId}`,
  dosePrefix: (schoolId: string, orderId: string, date?: string) => `HEALTH_DOSE#${schoolId}#${orderId}#${date ? `${date}#` : ''}`,
  /** Held while a due time's dose stands, so it cannot be recorded twice. */
  slot: (schoolId: string, orderId: string, date: string, dueTime: string) => `HEALTH_DOSE_SLOT#${schoolId}#${orderId}#${date}#${dueTime}`,
};

type OrderRow = MedicineOrder & { tenantId: string; entityKey: string; entityType: 'MEDICINE_ORDER'; schoolId: string; createdAt: string; createdBy: string; endedBy?: string };
type DoseRow = GivenDose & {
  tenantId: string; entityKey: string; entityType: 'DOSE_GIVEN'; schoolId: string; studentId: string; orderId: string; date: string;
  givenByUserId: string; note?: string; voided?: { at: string; byUserId: string; reason: string };
};
type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * #2384, #2542 — medicine orders and doses given (`ext:MedicineOrder`,
 * `ext:DoseGiven`). Only the nurse and the tenant admin see or write them for
 * the school; a family sees and writes its own child's. Nobody else gets any
 * of it. A wrong dose is marked wrong and kept. Same switch, logging and
 * audit rules as visits.
 */
@Injectable()
export class HealthMedicineService {
  private readonly logger = new Logger(HealthMedicineService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly room: HealthRoomService,
  ) {}

  async due(q: HealthDayQuery, context: RequestContext): Promise<MedicineDue> {
    const caller = await this.room.full(q.schoolId, context);
    const date = q.date ?? (await this.room.today(context));
    const orders = (await this.all<OrderRow>(caller.client, context, MedicineKeys.orderPrefix(q.schoolId)))
      .filter((o) => o.from <= date && date <= o.to && (!o.endedAt || o.endedAt.slice(0, 10) > date));
    const students = await this.room.students(caller.client, context, orders.map((o) => o.studentId));
    const items: MedicineDue['items'] = [];
    for (const o of orders) {
      const given = await this.doses(caller.client, context, q.schoolId, o.orderId, date);
      const base = {
        orderId: o.orderId, studentId: o.studentId, studentName: nameOf(students.get(o.studentId)), gradeLevel: students.get(o.studentId)?.currentGradeLevel ?? null,
        medicine: o.medicine, dose: o.dose, instructions: o.instructions, writtenBy: o.writtenBy,
      };
      if (o.asNeeded) items.push({ ...base, dueTime: null, given: given.map(toGiven) });
      else for (const dueTime of o.times) items.push({ ...base, dueTime, given: given.filter((d) => d.dueTime === dueTime).map(toGiven) });
    }
    items.sort((a, b) => (a.dueTime ?? '99').localeCompare(b.dueTime ?? '99') || a.studentName.localeCompare(b.studentName));
    if (orders.length) {
      await this.audit.commit(caller.client, context, [], [{
        schoolId: q.schoolId, action: 'HEALTH_MEDICINE_OPENED', target: { type: 'health_room', id: q.schoolId },
        after: { date, studentIds: [...new Set(orders.map((o) => o.studentId))] },
      }]);
    }
    return { date, items };
  }

  async create(dto: CreateMedicineOrderInput, context: RequestContext): Promise<MedicineOrder> {
    const caller = await this.room.full(dto.schoolId, context);
    const students = await this.room.students(caller.client, context, [dto.studentId]);
    this.room.assertHere(students.get(dto.studentId), dto.schoolId);
    return this.write(caller.client, context, dto.schoolId, dto, 'school');
  }

  async familyCreate(dto: CreateFamilyMedicineOrderInput, context: RequestContext): Promise<MedicineOrder> {
    const { client, schoolId } = await this.room.family(dto.studentId, context);
    const students = await this.room.students(client, context, [dto.studentId]);
    this.room.assertHere(students.get(dto.studentId), schoolId);
    return this.write(client, context, schoolId, dto, 'family');
  }

  async end(orderId: string, dto: EndMedicineOrderInput, context: RequestContext): Promise<MedicineOrder> {
    const caller = await this.room.full(dto.schoolId, context);
    const order = await this.order(caller.client, context, dto.schoolId, dto.studentId, orderId);
    this.room.assertHere((await this.room.students(caller.client, context, [dto.studentId])).get(dto.studentId), dto.schoolId);
    return this.close(caller.client, context, order);
  }

  async familyEnd(orderId: string, studentId: string, context: RequestContext): Promise<MedicineOrder> {
    const { client, schoolId } = await this.room.family(studentId, context);
    const order = await this.order(client, context, schoolId, studentId, orderId);
    if (order.writtenBy !== 'family') {
      throw new ForbiddenException({ code: 'HEALTH_ORDER_NOT_YOURS', message: 'The school wrote this order; ask the nurse to end it' });
    }
    return this.close(client, context, order);
  }

  async give(orderId: string, dto: GiveDoseInput, context: RequestContext): Promise<GivenDose> {
    const caller: Caller = await this.room.full(dto.schoolId, context);
    const order = await this.order(caller.client, context, dto.schoolId, dto.studentId, orderId);
    const students = await this.room.students(caller.client, context, [dto.studentId]);
    this.room.assertHere(students.get(dto.studentId), dto.schoolId);
    const date = await this.room.today(context);
    if (order.endedAt || order.from > date || order.to < date) {
      throw new ConflictException({ code: 'HEALTH_ORDER_NOT_ACTIVE', message: 'This order is not for today', meta: { orderId } });
    }
    if (order.asNeeded ? !!dto.dueTime : !order.times.includes(dto.dueTime ?? '')) {
      throw new BadRequestException({ code: 'HEALTH_DOSE_NOT_DUE', message: 'The order has no dose at this time', meta: { orderId } });
    }
    const doseId = randomUUID();
    const by = await this.room.actor(context, caller.scope);
    const row: DoseRow = {
      tenantId: context.tenantId, entityKey: MedicineKeys.dose(dto.schoolId, orderId, date, doseId), entityType: 'DOSE_GIVEN',
      schoolId: dto.schoolId, studentId: dto.studentId, orderId, date, doseId,
      dueTime: dto.dueTime ?? null, at: new Date().toISOString(), by: by.name, givenByUserId: context.userId,
      ...(dto.note && { note: dto.note }),
    };
    const TableName = this.dynamoDb.getTableName();
    const items: TransactItem[] = [{ Put: { TableName, Item: row } }];
    if (row.dueTime) {
      items.push({
        Put: {
          TableName, ConditionExpression: 'attribute_not_exists(entityKey)',
          Item: { tenantId: context.tenantId, entityKey: MedicineKeys.slot(dto.schoolId, orderId, date, row.dueTime), entityType: 'DOSE_SLOT', doseId },
        },
      });
    }
    try {
      await this.audit.commit(caller.client, context, items, [this.event(dto.schoolId, dto.studentId, orderId, 'HEALTH_DOSE_GIVEN')]);
    } catch (error) {
      if ((error as { name?: string }).name !== 'TransactionCanceledException') throw error;
      throw new ConflictException({ code: 'HEALTH_DOSE_ALREADY_GIVEN', message: 'This dose is already recorded', meta: { orderId } });
    }
    this.logger.log({ action: 'health_dose_given', orderId });
    return toGiven(row);
  }

  async voidDose(orderId: string, doseId: string, dto: VoidDoseInput, context: RequestContext): Promise<GivenDose> {
    const caller = await this.room.full(dto.schoolId, context);
    await this.order(caller.client, context, dto.schoolId, dto.studentId, orderId);
    this.room.assertHere((await this.room.students(caller.client, context, [dto.studentId])).get(dto.studentId), dto.schoolId);
    const row = (await this.all<DoseRow>(caller.client, context, MedicineKeys.dosePrefix(dto.schoolId, orderId))).find((d) => d.doseId === doseId && !d.voided);
    if (!row) throw new NotFoundException({ code: 'HEALTH_DOSE_NOT_FOUND', message: 'Dose not found', meta: { orderId } });
    const TableName = this.dynamoDb.getTableName();
    const items: TransactItem[] = [{ Put: { TableName, Item: { ...row, voided: { at: new Date().toISOString(), byUserId: context.userId, reason: dto.reason } } } }];
    if (row.dueTime) items.push({ Delete: { TableName, Key: { tenantId: context.tenantId, entityKey: MedicineKeys.slot(dto.schoolId, orderId, row.date, row.dueTime) } } });
    await this.audit.commit(caller.client, context, items, [this.event(dto.schoolId, dto.studentId, orderId, 'HEALTH_DOSE_MARKED_WRONG')]);
    this.logger.log({ action: 'health_dose_marked_wrong', orderId });
    return toGiven(row);
  }

  async familyList(studentId: string, context: RequestContext): Promise<FamilyMedicine> {
    const { client, schoolId } = await this.room.family(studentId, context);
    const orders = await this.all<OrderRow>(client, context, MedicineKeys.orderPrefix(schoolId, studentId));
    const items: FamilyMedicine['items'] = [];
    for (const o of orders.sort((a, b) => b.from.localeCompare(a.from))) {
      const given = await this.doses(client, context, schoolId, o.orderId);
      items.push({ ...toOrder(o), given: given.map((d) => ({ doseId: d.doseId, at: d.at, by: d.by })) });
    }
    return { items };
  }

  private async write(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, dto: CreateFamilyMedicineOrderInput, writtenBy: MedicineOrder['writtenBy']): Promise<MedicineOrder> {
    if (!!dto.asNeeded === !!dto.times) {
      throw new BadRequestException({ code: 'HEALTH_ORDER_TIMES', message: 'Give the times of day, or say as needed' });
    }
    const days = (Date.parse(dto.to) - Date.parse(dto.from)) / 86_400_000;
    if (days < 0 || days >= MAX_DAYS) throw new BadRequestException({ code: 'HEALTH_ORDER_DATES', message: 'An order runs from one day up to a year' });
    const orderId = randomUUID();
    const row: OrderRow = {
      tenantId: context.tenantId, entityKey: MedicineKeys.order(schoolId, dto.studentId, orderId), entityType: 'MEDICINE_ORDER',
      schoolId, orderId, studentId: dto.studentId, medicine: dto.medicine, dose: dto.dose,
      times: dto.times ? [...new Set(dto.times)].sort() : [], asNeeded: !!dto.asNeeded, from: dto.from, to: dto.to,
      instructions: dto.instructions ?? null, writtenBy, endedAt: null, createdAt: new Date().toISOString(), createdBy: context.userId,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }],
      [this.event(schoolId, dto.studentId, orderId, 'HEALTH_ORDER_WRITTEN')]);
    this.logger.log({ action: 'health_order_written', orderId, writtenBy });
    return toOrder(row);
  }

  private async close(client: DynamoDBDocumentClient, context: RequestContext, order: OrderRow): Promise<MedicineOrder> {
    if (order.endedAt) return toOrder(order);
    const next: OrderRow = { ...order, endedAt: new Date().toISOString(), endedBy: context.userId };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: next } }],
      [this.event(order.schoolId, order.studentId, order.orderId, 'HEALTH_ORDER_ENDED')]);
    this.logger.log({ action: 'health_order_ended', orderId: order.orderId });
    return toOrder(next);
  }

  private async order(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, studentId: string, orderId: string): Promise<OrderRow> {
    const row = await this.dynamoDb.getItem<OrderRow>(client, context.tenantId, MedicineKeys.order(schoolId, studentId, orderId), true);
    if (!row) throw new NotFoundException({ code: 'HEALTH_ORDER_NOT_FOUND', message: 'Order not found', meta: { orderId } });
    return row;
  }

  private async doses(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, orderId: string, date?: string): Promise<DoseRow[]> {
    const rows = await this.all<DoseRow>(client, context, MedicineKeys.dosePrefix(schoolId, orderId, date));
    return rows.filter((d) => !d.voided).sort((a, b) => a.at.localeCompare(b.at));
  }

  private all<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, limit, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  private event(schoolId: string, studentId: string, orderId: string, action: string) {
    return { schoolId, action, target: { type: 'medicine_order', id: orderId }, after: { studentId } };
  }
}

function toOrder(o: OrderRow): MedicineOrder {
  const { orderId, studentId, medicine, dose, times, asNeeded, from, to, instructions, writtenBy, endedAt } = o;
  return { orderId, studentId, medicine, dose, times, asNeeded, from, to, instructions, writtenBy, endedAt };
}

const toGiven = (d: DoseRow): GivenDose => ({ doseId: d.doseId, dueTime: d.dueTime, at: d.at, by: d.by });

function nameOf(s: StudentRow | undefined): string {
  return [s?.preferredName || s?.firstName, s?.lastName].filter(Boolean).join(' ') || 'Student';
}
