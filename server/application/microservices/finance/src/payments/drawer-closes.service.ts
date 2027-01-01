import { ConflictException, BadRequestException, Injectable } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import type { DrawerClose } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { BaseEntity, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { fromPaisa, toPaisa } from '../common/utils/money';
import { schoolDayOfStored } from '../common/utils/school-days';

interface DrawerCloseEntity extends BaseEntity, DrawerClose {
  entityType: 'DRAWER_CLOSE';
}

const prefix = (schoolId: string, day: string) => `DRAWER_CLOSE#${schoolId}#${day}#`;
export const drawerCloseKey = (schoolId: string, day: string, cashierId: string) => `${prefix(schoolId, day)}${cashierId}`;
const shiftDay = (day: string, by: number): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
};
const COUNTED = ['completed', 'partially_refunded', 'refunded'];

/**
 * Completed refunds on a payment that occurred on `day` (on the school's clock).
 * When `day` is omitted or a legacy refund has no timestamp, the refund is counted.
 * Later-day refunds belong to that later day's reconciliation, not the original collection day.
 */
export function refundedOnDayPaisa(
  refunds: ReadonlyArray<{ status: string; amount: number; refundedAt?: string | null; createdAt?: string }> | undefined,
  day?: string,
  timeZone?: string | null,
): number {
  return (refunds ?? []).reduce((n, r) => {
    if (r.status !== 'completed') return n;
    if (day) {
      const at = r.refundedAt ?? r.createdAt;
      if (at && schoolDayOfStored(at, timeZone) !== day) return n;
    }
    return n + toPaisa(r.amount);
  }, 0);
}

/** The cash a cashier took on a school day, net of completed refunds made on that same school day. */
export function expectedCashOf(
  payments: ReadonlyArray<Pick<PaymentEntity, 'gateway' | 'status' | 'amount' | 'refunds' | 'createdBy'>>,
  cashierId: string,
  day?: string,
  timeZone?: string | null,
): { amount: number; count: number } {
  let paisa = 0;
  let count = 0;
  for (const p of payments) {
    if (p.gateway !== 'cash' || p.createdBy !== cashierId || !COUNTED.includes(p.status)) continue;
    const refunded = refundedOnDayPaisa(p.refunds, day, timeZone);
    paisa += toPaisa(p.amount) - refunded;
    count++;
  }
  return { amount: fromPaisa(paisa), count };
}

@Injectable()
export class DrawerClosesService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  private async cashOfDay(schoolId: string, day: string, timeZone: string | null, context: RequestContext) {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const out: PaymentEntity[] = [];
    for (const status of COUNTED) {
      let cursor: Record<string, any> | undefined;
      do {
        const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
          client, 'GSI1', pk, undefined, 'eq', undefined, undefined, undefined, 500, true, cursor,
          { lower: `PAYMENT#${status}#${shiftDay(day, -1)}`, upper: `PAYMENT#${status}#${shiftDay(day, 1)}~` },
        );
        for (const p of result.items) {
          if (schoolDayOfStored(p.paidAt || p.createdAt, timeZone) === day) out.push(p);
        }
        cursor = result.lastEvaluatedKey ? JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString('utf8')) : undefined;
      } while (cursor);
    }
    return out;
  }

  /** Records the signed-in cashier's count for `day`; one close per cashier per day (409 DRAWER_ALREADY_CLOSED). */
  async close(
    schoolId: string,
    dto: { day: string; countedCash: number; note?: string },
    context: RequestContext,
  ): Promise<DrawerClose> {
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    if (dto.day > localIsoDate(timeZone)) {
      throw new BadRequestException({ code: FinanceErrors.DRAWER_DAY_IN_FUTURE, message: 'A drawer cannot be closed for a day that has not started' });
    }
    const expected = expectedCashOf(await this.cashOfDay(schoolId, dto.day, timeZone, context), context.userId, dto.day, timeZone);
    const now = new Date().toISOString();
    const entity: DrawerCloseEntity = {
      tenantId: context.tenantId,
      entityKey: drawerCloseKey(schoolId, dto.day, context.userId),
      entityType: 'DRAWER_CLOSE',
      schoolId,
      day: dto.day,
      cashierId: context.userId,
      expectedCash: expected.amount,
      countedCash: dto.countedCash,
      difference: fromPaisa(toPaisa(dto.countedCash) - toPaisa(expected.amount)),
      paymentCount: expected.count,
      ...(dto.note ? { note: dto.note } : {}),
      closedAt: now,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    try {
      await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
    } catch (err: any) {
      if (err?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: FinanceErrors.DRAWER_ALREADY_CLOSED, message: 'You already closed your drawer for this day' });
      }
      throw err;
    }
    return toDto(entity);
  }

  async list(schoolId: string, day: string, context: RequestContext): Promise<{ items: DrawerClose[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.query<DrawerCloseEntity>(client, context.tenantId, prefix(schoolId, day));
    return { items: result.items.map(toDto).sort((a, b) => a.closedAt.localeCompare(b.closedAt)) };
  }
}

function toDto(e: DrawerCloseEntity): DrawerClose {
  return {
    schoolId: e.schoolId, day: e.day, cashierId: e.cashierId, expectedCash: e.expectedCash, countedCash: e.countedCash,
    difference: e.difference, paymentCount: e.paymentCount, ...(e.note ? { note: e.note } : {}), closedAt: e.closedAt,
  };
}
