import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { RequestContext } from '../common/entities/base.entity';
import { DayRoutine, DayRoutineKeyBuilder } from '../common/entities/day-routine.entity';
import type { CreateDayRoutineDto, UpdateDayRoutineDto, DayRoutineResponseDto, DayRoutineListQueryDto } from '@aibrains/shared-types';
import { findOverlappingBlocks, routineAppliesOn, startOrder } from './day-routine.rules';

const toResponse = (r: DayRoutine): DayRoutineResponseDto => ({
  routineId: r.routineId,
  schoolId: r.schoolId,
  name: r.name,
  scope: r.scope,
  ...(r.gradeLevels?.length && { gradeLevels: r.gradeLevels }),
  ...(r.weekdays?.length && { weekdays: r.weekdays }),
  effectiveDate: r.effectiveDate,
  ...(r.endDate && { endDate: r.endDate }),
  blocks: [...r.blocks].sort(startOrder) as DayRoutineResponseDto['blocks'],
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

function assertBlocksUsable(blocks: Array<{ name: string; startTime: string; endTime: string }>): void {
  const clash = findOverlappingBlocks(blocks as never);
  if (clash) {
    throw new ConflictException({
      code: 'ROUTINE_BLOCKS_OVERLAP',
      message: `${clash[0].name} (${clash[0].startTime}-${clash[0].endTime}) overlaps ${clash[1].name} (${clash[1].startTime}-${clash[1].endTime})`,
    });
  }
}

/**
 * #1692 — hostel and school day routines. A routine is its own entity: it never
 * becomes a bell period, so attendance, teacher load, the timetable and Ed-Fi
 * cannot see it.
 */
@Injectable()
export class DayRoutineService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
  ) {}

  /** With `date`, only the routines in effect that day (the Today / portal read); otherwise every routine. */
  async list(schoolId: string, query: DayRoutineListQueryDto, context: RequestContext): Promise<{ items: DayRoutineResponseDto[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<DayRoutine>(
      this.dynamoDBClient, client, context.tenantId, DayRoutineKeyBuilder.prefix(schoolId), 'entityType = :t', { ':t': 'DAY_ROUTINE' },
    );
    const items = rows
      .filter((r) => r.isActive !== false)
      .filter((r) => !query.scope || r.scope === query.scope)
      .filter((r) => !query.date || routineAppliesOn(r, query.date, query.gradeLevel))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(toResponse);
    return { items };
  }

  async get(schoolId: string, routineId: string, context: RequestContext): Promise<DayRoutineResponseDto> {
    return toResponse(await this.load(schoolId, routineId, context));
  }

  async create(schoolId: string, dto: CreateDayRoutineDto, context: RequestContext): Promise<DayRoutineResponseDto> {
    assertBlocksUsable(dto.blocks);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const routineId = uuid();
    const now = new Date().toISOString();
    const entity: DayRoutine = {
      tenantId: context.tenantId,
      entityKey: DayRoutineKeyBuilder.routine(schoolId, routineId),
      entityType: 'DAY_ROUTINE',
      routineId,
      schoolId,
      name: dto.name,
      scope: dto.scope,
      ...(dto.gradeLevels?.length && { gradeLevels: dto.gradeLevels }),
      ...(dto.weekdays?.length && { weekdays: dto.weekdays }),
      effectiveDate: dto.effectiveDate,
      ...(dto.endDate && { endDate: dto.endDate }),
      blocks: dto.blocks,
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    await this.auditedWrite.emit(context, { schoolId, targetEntity: 'DAY_ROUTINE', targetEntityId: routineId, action: 'create', changes: [] });
    return toResponse(entity);
  }

  async update(schoolId: string, routineId: string, dto: UpdateDayRoutineDto, context: RequestContext): Promise<DayRoutineResponseDto> {
    const current = await this.load(schoolId, routineId, context);
    const next: DayRoutine = { ...current, ...dto, endDate: dto.endDate === undefined ? current.endDate : dto.endDate ?? undefined } as DayRoutine;
    if (!dto.endDate && dto.endDate !== undefined) delete next.endDate;
    if (next.endDate && next.endDate < next.effectiveDate) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'endDate must not be before effectiveDate' });
    }
    if (dto.blocks) assertBlocksUsable(dto.blocks);
    next.updatedAt = new Date().toISOString();
    next.updatedBy = context.userId;
    next.version = (current.version ?? 1) + 1;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.dynamoDBClient.putItem(client, next, 'attribute_exists(entityKey)');
    await this.auditedWrite.emit(context, {
      schoolId, targetEntity: 'DAY_ROUTINE', targetEntityId: routineId, action: 'update',
      changes: Object.keys(dto).map((field) => ({ field, oldValue: null, newValue: null })),
    });
    return toResponse(next);
  }

  async remove(schoolId: string, routineId: string, context: RequestContext): Promise<void> {
    const current = await this.load(schoolId, routineId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.dynamoDBClient.putItem(
      client,
      { ...current, isActive: false, updatedAt: new Date().toISOString(), updatedBy: context.userId, version: (current.version ?? 1) + 1 },
      'attribute_exists(entityKey)',
    );
    await this.auditedWrite.emit(context, { schoolId, targetEntity: 'DAY_ROUTINE', targetEntityId: routineId, action: 'delete', changes: [] });
  }

  private async load(schoolId: string, routineId: string, context: RequestContext): Promise<DayRoutine> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.getItem<DayRoutine>(client, context.tenantId, DayRoutineKeyBuilder.routine(schoolId, routineId));
    if (!row || row.isActive === false) throw new NotFoundException({ code: 'ROUTINE_NOT_FOUND', message: 'Routine not found' });
    return row;
  }
}
