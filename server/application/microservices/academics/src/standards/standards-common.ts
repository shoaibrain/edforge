import { ConflictException } from '@nestjs/common';
import type { Request } from 'express';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { v5 as uuidv5 } from 'uuid';
import { flag } from '@app/common-utils';
import type { TenantContext } from '@app/auth';
import type { RequestContext } from '../common/entities';

export type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const STANDARDS_NAMESPACE = 'a6f4b0c2-7d1e-4f35-9b8a-2c5e8d0f1a37';

/** A stable id from its natural key, so a repeated create or import lands on the same row. */
export function standardId(...parts: string[]): string {
  return uuidv5(parts.map(normalise).join('\u0000'), STANDARDS_NAMESPACE);
}

export function normalise(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** ACAD-S8 phase 2: standards writes stay off until `acadStandards` is on. */
export async function assertStandardsOn(): Promise<void> {
  if (!['on', 'enforce'].includes((await flag('academics', 'acadStandards')) ?? 'off')) {
    throw new ConflictException({ code: 'STANDARDS_DISABLED', message: 'Curriculum standards are not turned on for this tenant', meta: { flag: 'acadStandards' } });
  }
}

/** SET the defined fields, REMOVE the nulls; bound to the version read. */
export function versionedUpdate(
  table: string,
  key: { tenantId: string; entityKey: string },
  patch: Record<string, unknown>,
  expectedVersion: number,
  context: RequestContext,
  now: string,
): TransactItem {
  const names: Record<string, string> = { '#version': 'version' };
  const values: Record<string, unknown> = { ':now': now, ':by': context.userId, ':one': 1, ':v': expectedVersion };
  const sets = ['updatedAt = :now', 'updatedBy = :by', '#version = #version + :one'];
  const removes: string[] = [];
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    names[`#f_${field}`] = field;
    if (value === null) removes.push(`#f_${field}`);
    else {
      values[`:f_${field}`] = value;
      sets.push(`#f_${field} = :f_${field}`);
    }
  }
  return {
    Update: {
      TableName: table,
      Key: key,
      UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      ConditionExpression: '#version = :v',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    },
  };
}

export function contextOf(tenant: TenantContext, req: Request): RequestContext {
  return {
    userId: tenant.userId,
    tenantId: tenant.tenantId,
    email: tenant.email,
    emailVerified: tenant.emailVerified,
    role: tenant.globalRole,
    jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    username: tenant.username,
  };
}
