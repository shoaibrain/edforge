import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CollectionNotesService } from './collection-notes.service';
import { createCollectionNoteSchema } from '@aibrains/shared-types';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'Accountant' } as any;
const S = 'school-1';
const STU = '11111111-1111-4111-8111-111111111111';

function build(account: unknown = { totalPaid: 700 }, stored: any[] = []) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async () => account),
    putItem: jest.fn(),
    queryGSI: jest.fn(async () => ({ items: stored, hasMore: false })),
  };
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  return { service: new CollectionNotesService(ddb, identity), ddb };
}
const today = () => new Date(Date.now() + 5.75 * 3600e3).toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + 5.75 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);

describe('createCollectionNoteSchema', () => {
  it('requires the fields of each kind', () => {
    expect(createCollectionNoteSchema.safeParse({ kind: 'notice', studentId: STU, channel: 'whatsapp', text: 'Reminder sent' }).success).toBe(true);
    expect(createCollectionNoteSchema.safeParse({ kind: 'notice', studentId: STU, text: 'x' }).success).toBe(false);
    expect(createCollectionNoteSchema.safeParse({ kind: 'promise', studentId: STU, amount: 0, promisedDate: '2083-01-01' }).success).toBe(false);
    expect(createCollectionNoteSchema.safeParse({ kind: 'promise', studentId: STU, amount: 500 }).success).toBe(false);
    expect(createCollectionNoteSchema.safeParse({ kind: 'promise_cancelled', studentId: STU }).success).toBe(false);
  });
});

describe('CollectionNotesService.create', () => {
  it('records a notice with who and when', async () => {
    const { service, ddb } = build();
    const r = await service.create(S, { kind: 'notice', studentId: STU, channel: 'whatsapp', text: 'Fee reminder' }, ctx);
    expect(r).toMatchObject({ kind: 'notice', channel: 'whatsapp', text: 'Fee reminder', createdBy: 'u' });
    expect(ddb.putItem).toHaveBeenCalledWith({}, expect.objectContaining({ gsi1sk: expect.stringMatching(new RegExp(`^COLLECTION#${STU}#`)) }), 'attribute_not_exists(entityKey)');
  });

  it('snapshots the account payments on a promise', async () => {
    const { service, ddb } = build({ totalPaid: 700 });
    await service.create(S, { kind: 'promise', studentId: STU, amount: 2000, promisedDate: inDays(5) }, ctx);
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ kind: 'promise', amount: 2000, totalPaidAtPromise: 700 });
  });

  it('refuses a promise dated in the past or beyond 90 days', async () => {
    const { service } = build();
    await expect(service.create(S, { kind: 'promise', studentId: STU, amount: 1, promisedDate: inDays(-1) }, ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create(S, { kind: 'promise', studentId: STU, amount: 1, promisedDate: inDays(91) }, ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create(S, { kind: 'promise', studentId: STU, amount: 1, promisedDate: today() }, ctx)).resolves.toBeDefined();
  });

  it('refuses a student with no billing account', async () => {
    const { service } = build(null);
    await expect(service.create(S, { kind: 'notice', studentId: STU, channel: 'phone', text: 'Called' }, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cancels only a promise of that student', async () => {
    const promiseRow = { noteId: 'p1', kind: 'promise', studentId: STU, createdAt: '2083-01-01T00:00:00.000Z' };
    const ok = build({ totalPaid: 0 }, [promiseRow]);
    await expect(ok.service.create(S, { kind: 'promise_cancelled', studentId: STU, promiseId: 'p1' } as any, ctx)).resolves.toMatchObject({ kind: 'promise_cancelled', promiseId: 'p1' });
    const missing = build({ totalPaid: 0 }, []);
    await expect(missing.service.create(S, { kind: 'promise_cancelled', studentId: STU, promiseId: 'p1' } as any, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('CollectionNotesService.list', () => {
  it('lists newest first with the state of each promise', async () => {
    const rows = [
      { noteId: 'n1', kind: 'notice', channel: 'whatsapp', studentId: STU, schoolId: S, createdAt: '2083-01-01T00:00:00.000Z', createdBy: 'u' },
      { noteId: 'p1', kind: 'promise', amount: 300, promisedDate: '2020-01-05', totalPaidAtPromise: 0, studentId: STU, schoolId: S, createdAt: '2083-01-02T00:00:00.000Z', createdBy: 'u' },
    ];
    const { service } = build({ totalPaid: 0 }, rows);
    const r = await service.list(S, STU, ctx);
    expect(r.items.map((i) => i.id)).toEqual(['p1', 'n1']);
    expect(r.items[0].promiseState).toBe('broken');
  });
});
