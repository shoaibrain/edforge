jest.unmock('@aws-sdk/client-dynamodb');
jest.unmock('@aws-sdk/util-dynamodb');

import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  classifyLinkedPair,
  isConditionalBackfillConflict,
  isTransientBackfillError,
  runBackfill,
  type IdentityPhotoRow,
} from '../../../../../../scripts/backfill-linked-profile-photos';

const TENANT = 'tenant-1';
const PHOTO_KEY = `tenants/${TENANT}/media/photos/v1.jpg`;

function makeUser(overrides: Partial<IdentityPhotoRow> = {}): IdentityPhotoRow {
  return {
    tenantId: TENANT,
    entityKey: 'USER#user-1',
    entityType: 'USER',
    userId: 'user-1',
    staffId: 'staff-1',
    version: 1,
    ...overrides,
  };
}

function makeStaff(overrides: Partial<IdentityPhotoRow> = {}): IdentityPhotoRow {
  return {
    tenantId: TENANT,
    entityKey: 'STAFF#staff-1',
    entityType: 'STAFF',
    staffId: 'staff-1',
    userId: 'user-1',
    employmentStatus: 'active',
    version: 1,
    ...overrides,
  };
}

describe('backfill-linked-profile-photos (#2842)', () => {
  it('classifies archived/terminated STAFF with a photo and empty USER as ineligible_staff (matches apply)', () => {
    const user = makeUser();
    const archivedStaff = makeStaff({
      employmentStatus: 'terminated',
      archivedAt: '2026-12-01T00:00:00Z',
      photoKey: PHOTO_KEY,
      photoVersion: 'v1',
    });
    expect(classifyLinkedPair(user, archivedStaff)).toEqual({ kind: 'ineligible_staff' });

    const onLeaveStaff = makeStaff({
      employmentStatus: 'on_leave',
      photoKey: PHOTO_KEY,
      photoVersion: 'v1',
    });
    expect(classifyLinkedPair(user, onLeaveStaff)).toEqual({ kind: 'ineligible_staff' });

    const activeStaff = makeStaff({ photoKey: PHOTO_KEY, photoVersion: 'v1' });
    expect(classifyLinkedPair(user, activeStaff).kind).toBe('mirror_to_user');
  });

  it('distinguishes throttling TransactionCanceledException from conditional conflicts', () => {
    const throttled = Object.assign(new Error('throttled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ProvisionedThroughputExceeded' }, { Code: 'None' }],
    });
    expect(isTransientBackfillError(throttled)).toBe(true);
    expect(isConditionalBackfillConflict(throttled)).toBe(false);

    const throttledCode = Object.assign(new Error('throttled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ThrottlingError' }],
    });
    expect(isTransientBackfillError(throttledCode)).toBe(true);
    expect(isConditionalBackfillConflict(throttledCode)).toBe(false);

    const conflict = Object.assign(new Error('conflict'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    });
    expect(isTransientBackfillError(conflict)).toBe(false);
    expect(isConditionalBackfillConflict(conflict)).toBe(true);

    const unknownCancel = Object.assign(new Error('unknown cancel'), {
      name: 'TransactionCanceledException',
    });
    expect(isTransientBackfillError(unknownCancel)).toBe(false);
    expect(isConditionalBackfillConflict(unknownCancel)).toBe(false);
  });

  it('counts exhausted throttling TransactionCanceledException as errors (not concurrentConflict)', async () => {
    const user = makeUser({ photoKey: PHOTO_KEY, photoVersion: 'v1' });
    const staff = makeStaff();
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    let txCalls = 0;
    const send = jest.fn(async (cmd: { constructor: { name: string }; input: { ExpressionAttributeValues?: Record<string, { S?: string }> } }) => {
      const cmdName = cmd.constructor.name;
      if (cmdName === 'QueryCommand') {
        const type = cmd.input.ExpressionAttributeValues?.[':type']?.S;
        if (type === 'USER') return { Items: [marshall(user)] };
        return { Items: [] };
      }
      if (cmdName === 'GetItemCommand') {
        return { Item: marshall(staff) };
      }
      if (cmdName === 'TransactWriteItemsCommand') {
        txCalls++;
        throw Object.assign(new Error('Transaction cancelled due to throttling'), {
          name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: 'None' }, { Code: 'ProvisionedThroughputExceeded' }],
        });
      }
      throw new Error(`Unexpected command ${cmdName}`);
    });

    try {
      const summary = await runBackfill({
        client: { send } as unknown as DynamoDBClient,
        tableName: 'edforge-identity-basic',
        tenantId: TENANT,
        allTenants: false,
        dryRun: false,
        retryBaseDelayMs: 0,
      });

      expect(txCalls).toBe(5); // initial + 4 retries
      expect(summary.errors).toBe(1);
      expect(summary.concurrentConflict).toBe(0);
      expect(summary.mirroredToStaff).toBe(0);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('counts ConditionalCheckFailed TransactionCanceledException as concurrentConflict with zero errors', async () => {
    const user = makeUser({ photoKey: PHOTO_KEY, photoVersion: 'v1' });
    const staff = makeStaff();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    let txCalls = 0;
    const send = jest.fn(async (cmd: { constructor: { name: string }; input: { ExpressionAttributeValues?: Record<string, { S?: string }> } }) => {
      const cmdName = cmd.constructor.name;
      if (cmdName === 'QueryCommand') {
        const type = cmd.input.ExpressionAttributeValues?.[':type']?.S;
        if (type === 'USER') return { Items: [marshall(user)] };
        return { Items: [] };
      }
      if (cmdName === 'GetItemCommand') {
        return { Item: marshall(staff) };
      }
      if (cmdName === 'TransactWriteItemsCommand') {
        txCalls++;
        throw Object.assign(new Error('Transaction cancelled due to condition'), {
          name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
        });
      }
      throw new Error(`Unexpected command ${cmdName}`);
    });

    try {
      const summary = await runBackfill({
        client: { send } as unknown as DynamoDBClient,
        tableName: 'edforge-identity-basic',
        tenantId: TENANT,
        allTenants: false,
        dryRun: false,
        retryBaseDelayMs: 0,
      });

      expect(txCalls).toBe(1); // no retries on condition conflict
      expect(summary.concurrentConflict).toBe(1);
      expect(summary.errors).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
  });
});
