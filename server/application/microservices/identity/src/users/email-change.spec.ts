/**
 * CORE-13.B08 (DATA-13) — a verified Cognito email change follows to the USER
 * row, the linked STAFF row and, through a signed event, to academics; the
 * stored form is trimmed and lower-cased.
 */
import { Logger } from '@nestjs/common';
import { detailSignatureValid, newOutboxItem, normaliseEmail } from '@app/common-utils';
import { syncAccountEmail, USER_EMAIL_CHANGED, UserEmailChangedPublisher } from './email-change';
import { createStaffEntity } from '../common/entities/staff.entity';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'u1', email: 'old@example.test', globalRole: 'TenantUser', jwtToken: 'j' } as never;
const user = { userId: 'u1', email: 'old@example.test', staffId: 's1', firstName: 'A', lastName: 'B', globalRole: 'TenantUser', status: 'active' } as never;

function ddb() {
  return { getTableName: () => 'table', transactWrite: jest.fn().mockResolvedValue(undefined) };
}

describe('account email sync (CORE-13.B08)', () => {
  beforeEach(() => { for (const l of ['log', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('normalises: trimmed and lower-cased; blank is none', () => {
    expect(normaliseEmail('  Asha@Example.TEST ')).toBe('asha@example.test');
    expect(normaliseEmail('   ')).toBeUndefined();
    expect(normaliseEmail(undefined)).toBeUndefined();
  });

  it('the same email in another case is no change', async () => {
    const db = ddb();
    await expect(syncAccountEmail(db as never, {} as never, ctx, user, ' OLD@example.test')).resolves.toBe('unchanged');
    expect(db.transactWrite).not.toHaveBeenCalled();
  });

  it('a new email: USER (conditioned on the email read), linked STAFF, the outbox item and the audit row, in one write', async () => {
    const db = ddb();
    await expect(syncAccountEmail(db as never, {} as never, ctx, user, 'New@Example.test', new Date('2026-11-17T00:00:00Z'))).resolves.toBe('synced');
    const items = db.transactWrite.mock.calls[0][1];
    expect(items[0].Update).toMatchObject({
      Key: { tenantId: T, entityKey: 'USER#u1' },
      ConditionExpression: 'attribute_exists(entityKey) AND email = :old',
      ExpressionAttributeValues: expect.objectContaining({ ':email': 'new@example.test', ':old': 'old@example.test' }),
    });
    expect(items[1].Update).toMatchObject({ Key: { tenantId: T, entityKey: 'STAFF#s1' }, ExpressionAttributeValues: expect.objectContaining({ ':email': 'new@example.test', ':gsi2pk': 'EMAIL#new@example.test' }) });
    expect(items[2].Put.Item).toMatchObject({ kind: USER_EMAIL_CHANGED, payload: { userId: 'u1', email: 'new@example.test' } });
    expect(items[3].Put.Item).toMatchObject({ action: 'USER_EMAIL_CHANGED', actor: expect.objectContaining({ kind: 'system' }) });
  });

  it('a user with no staff record writes no STAFF update', async () => {
    const db = ddb();
    await syncAccountEmail(db as never, {} as never, ctx, { ...(user as object), staffId: undefined } as never, 'new@example.test');
    expect(db.transactWrite.mock.calls[0][1].filter((i: { Update?: { Key: { entityKey: string } } }) => i.Update?.Key.entityKey.startsWith('STAFF#'))).toEqual([]);
  });

  it('the publisher signs the event; a rejected publish throws; a malformed item is dropped', async () => {
    const send = jest.fn().mockResolvedValue({ FailedEntryCount: 0 });
    const pub = new UserEmailChangedPublisher({ EVENT_BUS_NAME: 'bus', JOB_CONTEXT_KEY: 'k' }, { send } as never);
    const detail = await pub.handle(newOutboxItem(T, USER_EMAIL_CHANGED, { userId: 'u1', email: 'new@example.test' }));
    expect(detail).toMatchObject({ eventType: 'UserEmailChanged', tenantId: T, userId: 'u1', email: 'new@example.test' });
    expect(detailSignatureValid(detail as Record<string, unknown>, 'k')).toBe(true);
    expect((send.mock.calls[0][0].input ?? send.mock.calls[0][0].params).Entries[0]).toMatchObject({ Source: 'edforge.identity-service', DetailType: 'UserEmailChanged' });
    send.mockResolvedValueOnce({ FailedEntryCount: 1, Entries: [{ ErrorCode: 'Throttled' }] });
    await expect(pub.handle(newOutboxItem(T, USER_EMAIL_CHANGED, { userId: 'u1', email: 'x@example.test' }))).rejects.toThrow('Throttled');
    await expect(pub.handle(newOutboxItem(T, USER_EMAIL_CHANGED, {}))).resolves.toBeUndefined();
  });

  it('a new staff record stores its email trimmed and lower-cased', () => {
    const s = createStaffEntity(T, 's9', { email: ' Teacher@Example.TEST ', firstName: 'A', lastSurname: 'B', primarySchoolId: 'S' } as never);
    expect(s).toMatchObject({ email: 'teacher@example.test', gsi2pk: 'EMAIL#teacher@example.test' });
  });
});
