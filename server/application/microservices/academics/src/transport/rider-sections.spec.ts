import { riderSectionLetters } from './rider-sections';

const room = (sectionId: string, sectionNumber: string, extra: Record<string, unknown> = {}) =>
  ({ sectionId, sectionNumber, gradeLevel: '8', courseName: 'Math', entityType: 'SECTION', ...extra });

async function letters(rooms: unknown[], enrolled: Record<string, string[]>) {
  const dynamo = {
    queryGSI: jest.fn(async (_c, _i, _pk, prefix: string) => ({
      items: prefix === 'SECTION#' ? rooms : (enrolled[prefix.split('#')[1]] ?? []).map((studentId) => ({ studentId })),
    })),
  };
  const students = new Map([['s1', { studentId: 's1', currentGradeLevel: '8' }], ['s2', { studentId: 's2', currentGradeLevel: '7' }]]);
  return Object.fromEntries(await riderSectionLetters(dynamo as never, {} as never, 't', 'school', students as never));
}

describe('rider section letters', () => {
  it('takes the register classroom over subject classrooms', async () => {
    expect(await letters([room('r', '8 B', { keepsDailyRegister: true }), room('x', '8 A')], { r: ['s1'], x: ['s1'] })).toEqual({ s1: 'B' });
  });

  it('with no register, needs the classrooms to agree', async () => {
    expect(await letters([room('a', '8 B'), room('b', '8 B')], { a: ['s1'], b: ['s1'] })).toEqual({ s1: 'B' });
    expect(await letters([room('a', '8 A'), room('b', '8 B')], { a: ['s1'], b: ['s1'] })).toEqual({});
  });

  it('ignores a classroom of another grade than the student is in', async () => {
    expect(await letters([room('a', '8 B')], { a: ['s2'] })).toEqual({});
  });
});
