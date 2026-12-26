import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { StudentsController } from './students.controller';

describe('reading one register import job', () => {
  const job = { jobId: 'job-1', schoolId: 'school-b' };
  const controller = new (StudentsController as any)(...Array(12).fill({}));
  controller.iemisImportJobsService = { get: async () => job };
 
  const read = (checkedSchoolId?: string) =>
    controller.getIemisImportJob('job-1', { tenantId: 't', userId: 'u', globalRole: 'User' }, { headers: {}, checkedSchoolId });

  it('is not found for someone whose permission was checked at another school', async () => {
    await expect(read('school-a')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('is returned at its own school, and to a tenant admin who names no school', async () => {
    await expect(read('school-b')).resolves.toBe(job);
    await expect(read()).resolves.toBe(job);
  });
});
