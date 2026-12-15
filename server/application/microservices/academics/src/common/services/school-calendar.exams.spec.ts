/** #1921 — draft exams stay private to staff who can create exams. */
import { describe, expect, it, jest } from '@jest/globals';
import { SchoolCalendarService } from './school-calendar.service';

function service(canCreate: boolean) {
  const svc: any = new SchoolCalendarService({} as any, {} as any);
  jest.spyOn(svc, 'allowed').mockImplementation((async (_r: string, action: string) => action === 'view' || canCreate) as any);
  jest.spyOn(svc, 'tenantClient').mockResolvedValue({} as any);
  svc.dynamoDBClient = { getTableName: () => 't' };
  jest.spyOn(svc, 'queryAll').mockResolvedValue([
    { examId: 'a', examName: 'Draft', examType: 'terminal', status: 'draft', startDate: '2027-01-05', endDate: '2027-01-09' },
    { examId: 'b', examName: 'Live', examType: 'terminal', status: 'scheduled', startDate: '2027-01-06', endDate: '2027-01-10' },
  ] as any);
  return svc;
}

describe('SchoolCalendarService exams layer — drafts (#1921)', () => {
  const ctx = { tenantId: 't', userId: 'u', role: 'Teacher' } as any;
  it('hides draft exams from people who cannot create exams', async () => {
    const out = await service(false).exams('s', '2027-01-01', '2027-01-31', ctx);
    expect(out.map((e: any) => e.examId)).toEqual(['b']);
  });
  it('shows drafts to exam staff', async () => {
    const out = await service(true).exams('s', '2027-01-01', '2027-01-31', ctx);
    expect(out.map((e: any) => e.examId)).toEqual(['a', 'b']);
  });
});
