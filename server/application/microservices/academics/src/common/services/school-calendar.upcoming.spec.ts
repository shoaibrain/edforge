/** #1611 — the next events, holidays and exams, with Bikram Sambat dates for a BS archetype. */
import { describe, expect, it, jest } from '@jest/globals';
import { SchoolCalendarService } from './school-calendar.service';

function service(calendarSystem: 'bikram_sambat' | 'gregorian') {
  const svc: any = new SchoolCalendarService({ getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu') } as any, {} as any);
  jest.spyOn(svc, 'range').mockResolvedValue({
    calendarSystem,
    blocks: [
      { blockId: 'b1', blockName: 'Dashain', blockDescriptor: 'religious_festival', startDate: '2026-12-20', endDate: '2026-12-25' },
      { blockId: 'b2', blockName: 'Sports day', blockDescriptor: 'other', startDate: '2026-12-16', endDate: '2026-12-16' },
      { blockId: 'b3', blockName: 'Over', blockDescriptor: 'other', startDate: '2026-12-01', endDate: '2026-12-02' },
    ],
    exams: [{ examId: 'e1', examName: 'Terminal', examType: 'terminal', status: 'scheduled', termId: 't', startDate: '2026-12-18', endDate: '2026-12-22' }],
  } as any);
  return svc as SchoolCalendarService;
}

describe('SchoolCalendarService.upcoming', () => {
  const now = new Date('2026-12-14T06:00:00Z');

  it('merges blocks and exams, drops what is over, orders by start and honours the limit', async () => {
    const out = await service('gregorian').upcoming('s', 2, {} as any, now);
    expect(out.items.map((i) => [i.kind, i.title])).toEqual([['event', 'Sports day'], ['exam', 'Terminal']]);
    expect(out.items[0].startDateBs).toBeUndefined();
  });

  it('adds the BS start date for a Bikram Sambat school', async () => {
    const out = await service('bikram_sambat').upcoming('s', 5, {} as any, now);
    expect(out.items.map((i) => i.kind)).toEqual(['event', 'exam', 'holiday']);
    expect(out.items[0].startDateBs).toMatch(/^20\d\d-\d\d-\d\d$/);
  });
});
