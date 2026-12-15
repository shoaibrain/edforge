import { buildExamTimetable, HEAVY_DAY_PAPERS } from './exam-timetable';

const exam = { examId: 'e1', startDate: '2027-01-11', endDate: '2027-01-13', gradeLevels: ['9', '10', '8'] };
const p = (id: string, over: Record<string, unknown> = {}) => ({ examCourseId: id, courseId: `c-${id}`, courseName: id, gradeLevels: ['9', '10'], ...over });

describe('buildExamTimetable', () => {
  it('groups papers by day in time order and lists undated papers apart', () => {
    const t = buildExamTimetable(exam, [
      p('Science', { sittingDate: '2027-01-12', startTime: '13:00', endTime: '14:00' }),
      p('English', { sittingDate: '2027-01-11', startTime: '10:00', endTime: '11:00' }),
      p('Maths', { sittingDate: '2027-01-12', startTime: '09:00', endTime: '10:00' }),
      p('Nepali'),
    ]);
    expect(t.days.map((d) => d.date)).toEqual(['2027-01-11', '2027-01-12']);
    expect(t.days[1]!.papers.map((x) => x.courseName)).toEqual(['Maths', 'Science']);
    expect(t.unscheduled.map((x) => x.courseName)).toEqual(['Nepali']);
    expect(t.advice).toEqual([]);
  });

  it('flags an overlap only for papers that share a grade', () => {
    const t = buildExamTimetable(exam, [
      p('Science', { sittingDate: '2027-01-11', startTime: '10:00', endTime: '12:00' }),
      p('Maths', { sittingDate: '2027-01-11', startTime: '11:00', endTime: '13:00', gradeLevels: ['10'] }),
      p('Art', { sittingDate: '2027-01-11', startTime: '11:00', endTime: '13:00', gradeLevels: ['8'] }),
      p('Back to back', { sittingDate: '2027-01-11', startTime: '12:00', endTime: '13:00', gradeLevels: ['9'] }),
    ]);
    const overlaps = t.advice.filter((a) => a.code === 'PAPER_OVERLAP');
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]).toMatchObject({ date: '2027-01-11', gradeLevels: ['10'], examCourseIds: ['Science', 'Maths'] });
  });

  it('flags a heavy day and the grades with no sitting', () => {
    const papers = Array.from({ length: HEAVY_DAY_PAPERS }, (_, i) => p(`P${i}`, { sittingDate: '2027-01-13', startTime: `0${8 + i}:00`, endTime: `0${8 + i}:45` }));
    const t = buildExamTimetable(exam, papers);
    expect(t.advice.filter((a) => a.code === 'GRADE_HEAVY_DAY').map((a) => a.gradeLevels[0]).sort()).toEqual(['10', '9']);
    expect(t.gradesWithoutSitting).toEqual(['8']);
  });
});
