import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { HostelFeePreviewWebhookController } from './hostel-fee-preview-webhook.controller';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';

describe('HostelFeePreviewWebhookController', () => {
  const previews = { preview: jest.fn().mockResolvedValue({ items: [] }) };
  const controller = new HostelFeePreviewWebhookController(previews as any);
  const req = { headers: { authorization: 'Bearer jwt' } } as any;
  const tenant = { tenantId: 't', userId: 'u' } as any;

  it('is internal only', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, HostelFeePreviewWebhookController)).toContain(InternalApiKeyGuard);
  });

  it('refuses a body without a period', () => {
    expect(() => controller.preview({ schoolId: SCHOOL, studentId: STUDENT, academicYear: '2083' }, req, tenant)).toThrow(BadRequestException);
  });

  it('asks the service with the tenant from the verified token', async () => {
    await controller.preview({ schoolId: SCHOOL, studentId: STUDENT, academicYear: '2083', billingPeriod: 'January 2027', tenantId: 'other' }, req, tenant);
    expect(previews.preview).toHaveBeenCalledWith(SCHOOL, { studentId: STUDENT, academicYear: '2083', billingPeriod: 'January 2027' }, expect.objectContaining({ tenantId: 't', jwtToken: 'jwt', schoolId: SCHOOL }));
  });
});
