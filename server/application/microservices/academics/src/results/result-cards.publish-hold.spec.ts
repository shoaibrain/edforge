/** Publishing an exam's results is all or nothing, driven through the real publish path. */
import { describe, expect, it, jest } from '@jest/globals';
import { ResultCardsService } from './result-cards.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const dto = { schoolId: '22222222-2222-4222-8222-222222222222', examId: '11111111-1111-4111-8111-111111111111' };

type Row = Record<string, any>;

const card = (cardId: string): Row => ({
  entityKey: `card-${cardId}`, entityType: 'RESULT_CARD', tenantId: 't1', cardId, enrollmentId: `e-${cardId}`,
  schoolId: dto.schoolId, examId: dto.examId, studentId: `s-${cardId}`, status: 'draft', version: 1, isActive: true,
  isTerminalExam: true, courseScores: [],
});

function table(cardIds: string[]) {
  const rows = new Map<string, Row>(cardIds.map((id) => [id, card(id)]));
  const others = new Map<string, Row>();
  const exam = { examId: dto.examId, schoolId: dto.schoolId, isActive: true };
  const broken = new Set<string>();
  /** Cards whose first write lands but answers as refused. */
  const lostReply = new Set<string>();
  /** The same, answering with an error that says nothing about the write. */
  const timedOut = new Set<string>();
  const ddb: any = {
    getClient: async () => ({}),
    getItem: async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('RESULT_PUBLISH_RUN#')) return others.has(key) ? { ...others.get(key) } : null;
      if (key.startsWith('RESULT_CARD#')) {
        const found = [...rows.values()].find((r) => key.includes(r.cardId));
        return found ? { ...found } : null;
      }
      return { ...exam };
    },
    queryGSI: async () => ({ items: [...rows.values()].map((r) => ({ ...r })), hasMore: false }),
    putItem: async (_c: unknown, item: Row, condition?: string, _n?: unknown, values: Row = {}) => {
      if (broken.has(item.cardId)) throw new Error('write failed');
      if (item.entityType === 'RESULT_CARD') {
        rows.set(item.cardId, { ...item });
        if (lostReply.delete(item.cardId)) throw refused();
        if (timedOut.delete(item.cardId)) throw new Error('timed out');
        return;
      }
      const stored = others.get(item.entityKey);
      if (condition && (condition === 'attribute_not_exists(entityKey)' ? stored : stored?.version !== values[':v'])) throw refused();
      others.set(item.entityKey, { ...item });
    },
  };
  return { ddb, rows, others, broken, lostReply, timedOut };
}

const refused = () => Object.assign(new Error('refused'), { name: 'ConditionalCheckFailedException' });

function service(ddb: unknown, followUp: (n: { cardId: string }) => Promise<void> = async () => undefined) {
  const events: any = { publishResultPublished: jest.fn(async () => undefined) };
  const handoff: any = { handleResultPublished: jest.fn(followUp) };
  return { svc: new ResultCardsService(ddb as any, events, handoff), events, handoff };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('publishing an exam’s results is all or nothing', () => {
  it('leaves no card published when one card cannot be written', async () => {
    const t = table(['aaa', 'bbb', 'ccc']);
    t.broken.add('bbb');
    const { svc, events } = service(t.ddb);
    const out = await svc.publishExamCards(dto, ctx);
    expect(out.failed.map((f) => f.cardId)).toEqual(['bbb']);
    expect([...t.rows.values()].map((r) => r.status)).toEqual(['draft', 'draft', 'draft']);
    expect(out.published).toBe(0);
    expect(events.publishResultPublished).not.toHaveBeenCalled();
  });

  it('runs the next-year follow-up again after a run that died before finishing it', async () => {
    const t = table(['aaa']);
    const first = service(t.ddb, () => new Promise<void>(() => undefined));
    void first.svc.publishExamCards(dto, ctx);
    await settle();
    const second = service(t.ddb);
    await second.svc.publishExamCards(dto, ctx);
    await settle();
    expect(second.handoff.handleResultPublished).toHaveBeenCalledWith(expect.objectContaining({ cardId: 'aaa' }));
  });

  it('puts back a card whose write landed but answered as refused', async () => {
    const t = table(['aaa', 'bbb']);
    t.lostReply.add('aaa');
    t.broken.add('bbb');
    const { svc } = service(t.ddb);
    const out = await svc.publishExamCards(dto, ctx);
    expect(out).toMatchObject({ held: true, alreadyPublished: 0 });
    expect([...t.rows.values()].map((r) => r.status)).toEqual(['draft', 'draft']);
  });

  it('puts back a card whose write landed but timed out', async () => {
    const t = table(['aaa', 'bbb']);
    t.timedOut.add('aaa');
    const { svc } = service(t.ddb);
    await expect(svc.publishExamCards(dto, ctx)).resolves.toMatchObject({ held: true });
    expect([...t.rows.values()].map((r) => r.status)).toEqual(['draft', 'draft']);
  });

  it('puts back a card an unfinished run wrote when its student is now left out', async () => {
    const t = table(['aaa', 'bbb']);
    t.rows.set('aaa', { ...card('aaa'), status: 'published', publishRunId: 'r1' });
    t.others.set(`RESULT_PUBLISH_RUN#${dto.schoolId}#${dto.examId}`, {
      entityKey: `RESULT_PUBLISH_RUN#${dto.schoolId}#${dto.examId}`, runId: 'r1', state: 'open',
      claimedAt: new Date(0).toISOString(), excludeStudentIds: [], followUpDone: false, version: 1,
    });
    const { svc } = service(t.ddb);
    await expect(svc.publishExamCards({ ...dto, excludeStudentIds: ['s-aaa'] }, ctx)).resolves.toMatchObject({ published: 1, leftOut: 1 });
    expect([...t.rows.values()].map((r) => r.status)).toEqual(['draft', 'published']);
  });

  it('counts such a card as written when the run goes through', async () => {
    const t = table(['aaa']);
    t.lostReply.add('aaa');
    const { svc, handoff } = service(t.ddb);
    await expect(svc.publishExamCards(dto, ctx)).resolves.toMatchObject({ published: 1, alreadyPublished: 0, held: false });
    await settle();
    expect(handoff.handleResultPublished).toHaveBeenCalledWith(expect.objectContaining({ cardId: 'aaa' }));
  });

  it.each(['before any run', 'after a held run'])('lets only one of two presses at once run, %s', async (when) => {
    const t = table(['aaa', 'bbb']);
    const { svc } = service(t.ddb);
    if (when === 'after a held run') {
      t.broken.add('bbb');
      await svc.publishExamCards(dto, ctx);
      t.broken.delete('bbb');
    }
    const both = await Promise.allSettled([svc.publishExamCards(dto, ctx), svc.publishExamCards(dto, ctx)]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(both.find((r) => r.status === 'rejected')).toMatchObject({ reason: { response: { errorCode: 'RESULT_RUN_OPEN' } } });
  });
});
