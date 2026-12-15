import { collectionOf } from './promise-state';
import type { CollectionNoteEntity } from '../common/entities/collection-note.entity';

const note = (o: Partial<CollectionNoteEntity>): CollectionNoteEntity =>
  ({ noteId: 'n', kind: 'notice', studentId: 's', schoolId: 'sc', createdAt: '2083-01-01T00:00:00.000Z', ...o }) as CollectionNoteEntity;
const promise = (id: string, at: string, date: string, amount = 1000, paidAtPromise = 500) =>
  note({ noteId: id, kind: 'promise', createdAt: at, promisedDate: date, amount, totalPaidAtPromise: paidAtPromise });

describe('collectionOf', () => {
  it('is pending until the promised day passes, then broken when unpaid', () => {
    const p = [promise('p1', '2083-01-01T00:00:00.000Z', '2083-01-10')];
    expect(collectionOf(p, 500, '2083-01-10').promise?.state).toBe('pending');
    expect(collectionOf(p, 500, '2083-01-11').promise?.state).toBe('broken');
  });

  it('is kept once payments since the promise reach its amount, before or after the day', () => {
    const p = [promise('p1', '2083-01-01T00:00:00.000Z', '2083-01-10')];
    expect(collectionOf(p, 1500, '2083-01-05').promise?.state).toBe('kept');
    expect(collectionOf(p, 1500, '2083-02-01').promise?.state).toBe('kept');
    expect(collectionOf(p, 1499, '2083-02-01').promise?.state).toBe('broken');
  });

  it('a newer promise supersedes the older one', () => {
    const r = collectionOf([promise('p1', '2083-01-01T00:00:00.000Z', '2083-01-10'), promise('p2', '2083-01-12T00:00:00.000Z', '2083-01-20')], 500, '2083-01-15');
    expect(r.states.get('p1')).toBe('superseded');
    expect(r.promise).toMatchObject({ id: 'p2', state: 'pending' });
  });

  it('a cancel ends the promise it names and leaves none in force', () => {
    const r = collectionOf([promise('p1', '2083-01-01T00:00:00.000Z', '2083-01-10'), note({ noteId: 'c', kind: 'promise_cancelled', promiseId: 'p1', createdAt: '2083-01-02T00:00:00.000Z' })], 500, '2083-02-01');
    expect(r.states.get('p1')).toBe('cancelled');
    expect(r.promise).toBeUndefined();
  });

  it('reports the latest notice', () => {
    const r = collectionOf([note({ noteId: 'a', channel: 'whatsapp', createdAt: '2083-01-01T00:00:00.000Z' }), note({ noteId: 'b', channel: 'phone', createdAt: '2083-01-05T00:00:00.000Z' })], 0, '2083-01-06');
    expect(r.lastNotice).toEqual({ sentAt: '2083-01-05T00:00:00.000Z', channel: 'phone' });
  });
});
