/**
 * Counter Methods Entity (#2358)
 *
 * Which offline ways of paying (cash, cheque, bank transfer) a school's
 * counter takes. One row per school, read by key only (no index).
 *
 * PK: tenantId
 * SK: COUNTER_METHODS#{schoolId}
 */

import type { CounterMethodSwitches } from '@aibrains/shared-types';
import { BaseEntity, EntityKeyBuilder } from './base.entity';

export interface CounterMethodsEntity extends BaseEntity {
  entityType: 'COUNTER_METHODS';
  schoolId: string;
  methods: CounterMethodSwitches;
}

export function createCounterMethodsEntity(
  tenantId: string,
  schoolId: string,
  methods: CounterMethodSwitches,
  userId: string,
): CounterMethodsEntity {
  const now = new Date().toISOString();
  return {
    tenantId,
    entityKey: EntityKeyBuilder.counterMethods(schoolId),
    entityType: 'COUNTER_METHODS',
    schoolId,
    methods,
    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}
