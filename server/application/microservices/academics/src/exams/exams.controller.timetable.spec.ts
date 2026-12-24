import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import type { TenantContext } from '@app/auth';
import { ExamsController } from './exams.controller';

const tenant = { userId: 'u1', tenantId: 't1', email: 'a@b.c', emailVerified: true, globalRole: 'StandardUser' } as unknown as TenantContext;
const req = { headers: { authorization: 'Bearer tok' } } as unknown as Request;

describe('ExamsController GET :examId?view=timetable', () => {
  const timetable = jest.fn();
  const summary = jest.fn();
  const getExam = jest.fn();
  const controller = new ExamsController({ getExam } as never, { timetable, summary } as never);

  beforeEach(() => jest.clearAllMocks());

  it('reads the timetable for any exam viewer, school-wide', async () => {
    timetable.mockResolvedValue({ examId: 'e1', days: [] });
    await expect(controller.getExam('e1', 's1', 'timetable', tenant, req)).resolves.toEqual({ examId: 'e1', days: [] });
    expect(timetable).toHaveBeenCalledWith('e1', 's1', expect.objectContaining({ tenantId: 't1', userId: 'u1', jwtToken: 'tok' }));
    expect(summary).not.toHaveBeenCalled();
    expect(getExam).toHaveBeenCalledWith('e1', 's1', expect.objectContaining({ tenantId: 't1' }));
  });

  it('a draft the caller cannot see reads as missing on the timetable and summary views too', async () => {
    getExam.mockRejectedValue(new NotFoundException('Exam e1 not found'));
    await expect(controller.getExam('e1', 's1', 'timetable', tenant, req)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.getExam('e1', 's1', 'summary', tenant, req)).rejects.toBeInstanceOf(NotFoundException);
    expect(timetable).not.toHaveBeenCalled();
    expect(summary).not.toHaveBeenCalled();
  });

  it('passes an unknown exam through as 404', async () => {
    timetable.mockRejectedValue(new NotFoundException({ errorCode: 'EXAM_NOT_FOUND' }));
    await expect(controller.getExam('nope', 's1', 'timetable', tenant, req)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('still needs schoolId', async () => {
    await expect(controller.getExam('e1', '', 'timetable', tenant, req)).rejects.toBeInstanceOf(BadRequestException);
  });
});
