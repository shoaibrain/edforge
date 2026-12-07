import { schoolCalendarIncludeSchema, schoolCalendarResponseSchema } from './school-calendar.schema';

const base = {
  schoolId: 's',
  academicYearId: 'ay',
  calendarSystem: 'gregorian' as const,
  schoolWeek: [1, 2, 3, 4, 5],
  startDate: '2026-10-19',
  endDate: '2026-10-20',
  instructionalDays: 1,
  months: [{ calendarMonth: '2026-10', startDate: '2026-10-01', endDate: '2026-10-31', instructionalDays: 1 }],
  days: [
    { date: '2026-10-19', weekday: 1, calendarDate: '2026-10-19', isInstructionalDay: true, source: 'week' as const },
    { date: '2026-10-20', weekday: 2, calendarDate: '2026-10-20', isInstructionalDay: false, reason: 'vacation' as const, source: 'calendar' as const, name: 'Dashain' },
  ],
};

describe('schoolCalendarResponseSchema', () => {
  it('accepts days with and without a name, and a response without blocks', () => {
    expect(schoolCalendarResponseSchema.parse(base).days[1].name).toBe('Dashain');
  });

  it('accepts blocks, with or without the child event type and date count', () => {
    const parsed = schoolCalendarResponseSchema.parse({
      ...base,
      blocks: [
        { blockId: 'b-1', blockName: 'Dashain', blockDescriptor: 'religious_festival', startDate: '2026-10-20', endDate: '2026-10-28', childEventType: 'break', childDateCount: 9 },
        { blockId: 'b-2', blockName: 'Exams', blockDescriptor: 'exam_block', startDate: '2026-10-10', endDate: '2026-10-19' },
      ],
    });
    expect(parsed.blocks).toHaveLength(2);
  });

  it('rejects a block with an unknown descriptor', () => {
    expect(schoolCalendarResponseSchema.safeParse({
      ...base, blocks: [{ blockId: 'b', blockName: 'x', blockDescriptor: 'party', startDate: '2026-10-20', endDate: '2026-10-20' }],
    }).success).toBe(false);
  });
});

describe('schoolCalendarIncludeSchema', () => {
  it('accepts only blocks', () => {
    expect(schoolCalendarIncludeSchema.safeParse('blocks').success).toBe(true);
    expect(schoolCalendarIncludeSchema.safeParse('days').success).toBe(false);
  });
});
