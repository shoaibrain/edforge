/** `acadCardAttendance`: the term's attendance kept on a card as it is published. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as utils from '@app/common-utils';
import { ResultCardsService } from './result-cards.service';

jest.mock('@app/common-utils', () => ({
  ...(jest.requireActual('@app/common-utils') as object),
  academicFlagOn: jest.fn(),
}));

const flag = utils.academicFlagOn as jest.Mock<any>;
const operator = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const scheduled = { ...operator, jwtToken: '' };
const term = { startDate: '2026-04-14', endDate: '2026-07-10', totalDays: 60, present: 55, absent: 3, late: 2, excused: 2, halfDay: 1, attendanceRate: 95 };
const basis = { startDate: '2026-04-14', endDate: '2026-07-10', counting: {}, schoolDays: null };
const card = (cardId: string) => ({
  cardId, enrollmentId: `e-${cardId}`, studentId: `s-${cardId}`, schoolId: 'school-1', academicYearId: 'year-1', termId: 'term-1',
  examId: 'exam-1', status: 'draft', isActive: true, courseScores: [], version: 1, gradingPolicyId: 'policy-1', createdAt: '2026-07-01T00:00:00.000Z',
});

const policy = {
  isActive: true, schemeType: 'division', updatedAt: '2026-06-01T00:00:00.000Z',
  letterGrades: [{ letter: 'A', minPercentage: 80, maxPercentage: 100, gpaPoints: 4, isPassing: true }],
  divisions: [{ label: 'First Division', minPercentage: 65 }],
};

function setup(read: () => Promise<Map<string, unknown>> = async () => new Map([['s-a', term]]), saved: object = policy) {
  const cards = new Map([['a', card('a')], ['b', card('b')]]);
  const ddb: any = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    getItem: jest.fn<any>(async (_c: unknown, _t: unknown, key: string) =>
      key.startsWith('GRADEPOLICY#') ? saved : [...cards.values()].find((c) => key.includes(`e-${c.cardId}`)) ?? { isActive: true }),
    queryGSI: jest.fn<any>(async () => ({ items: [...cards.values()], hasMore: false })),
    putItem: jest.fn<any>(async (_c: unknown, item: ReturnType<typeof card>) => { cards.set(item.cardId, item); }),
  };
  const termAttendance = jest.fn<any>(read);
  const termBasis = jest.fn<any>().mockResolvedValue(basis);
  const service = new ResultCardsService(
    ddb, { publishResultPublished: async () => undefined } as any, { handleResultPublished: async () => undefined } as any, { termBasis, termAttendance } as any,
  );
  return { service, cards, termBasis, termAttendance };
}

describe('result cards keep the term attendance', () => {
  beforeEach(() => { flag.mockReset().mockResolvedValue(true); });

  it('saves it when one card is published', async () => {
    const { service, cards, termAttendance } = setup();
    const out = await service.publishResultCard('a', 'e-a', {}, operator, undefined, 'school-1');
    expect(out.attendance).toEqual(term);
    expect((cards.get('a') as any).attendance).toEqual(term);
    expect(termAttendance).toHaveBeenCalledWith(basis, 'school-1', 'year-1', ['s-a'], operator, {});
  });

  it('reads the term once for a whole exam, and leaves a student with none without it', async () => {
    const { service, cards, termAttendance } = setup();
    await service.publishExamCards({ schoolId: 'school-1', examId: 'exam-1' }, operator);
    expect(termAttendance).toHaveBeenCalledTimes(1);
    expect((cards.get('a') as any).attendance).toEqual(term);
    expect(cards.get('b')).toMatchObject({ status: 'published' });
    expect(cards.get('b')).not.toHaveProperty('attendance');
  });

  it('publishes without it when the read fails, asking once', async () => {
    const { service, cards, termAttendance } = setup(async () => { throw new Error('down'); });
    const out = await service.publishExamCards({ schoolId: 'school-1', examId: 'exam-1' }, operator);
    expect(out).toMatchObject({ published: 2, failed: [] });
    expect(termAttendance).toHaveBeenCalledTimes(1);
    expect(cards.get('a')).not.toHaveProperty('attendance');
  });

  it('saves it on the scheduled publish from the term read when the time was set', async () => {
    const { service, cards, termBasis, termAttendance } = setup();
    await service.publishExamCards({ schoolId: 'school-1', examId: 'exam-1' }, scheduled, {} as any, basis as any);
    expect(termBasis).not.toHaveBeenCalled();
    expect(termAttendance).toHaveBeenCalledWith(basis, 'school-1', 'year-1', ['s-a', 's-b'], scheduled, {});
    expect((cards.get('a') as any).attendance).toEqual(term);
  });

  it('drops it from the cards of a run that is put back', async () => {
    const { service, cards } = setup();
    const put = (service as any).dynamoDBClient.putItem;
    const save = put.getMockImplementation();
    put.mockImplementation(async (c: unknown, item: any, ...rest: unknown[]) => {
      if (item.cardId === 'b' && item.status === 'published') throw new Error('no');
      return save(c, item, ...rest);
    });
    await expect(service.publishExamCards({ schoolId: 'school-1', examId: 'exam-1' }, operator)).resolves.toMatchObject({ held: true });
    expect(cards.get('a')).toMatchObject({ status: 'draft' });
    expect((cards.get('a') as any).attendance).toBeUndefined();
  });

  it('reads nothing when switched off, or on a schedule set without the term', async () => {
    const onSchedule = setup();
    await onSchedule.service.publishResultCard('a', 'e-a', {}, scheduled, undefined, 'school-1');
    flag.mockResolvedValue(false);
    const off = setup();
    await off.service.publishResultCard('a', 'e-a', {}, operator, undefined, 'school-1');
    expect(onSchedule.termAttendance).not.toHaveBeenCalled();
    expect(off.termAttendance).not.toHaveBeenCalled();
    expect(off.cards.get('a')).not.toHaveProperty('attendance');
  });
});
