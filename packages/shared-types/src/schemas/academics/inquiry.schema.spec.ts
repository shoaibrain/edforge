import { admitInquiryResponseSchema, inquiryResponseSchema, inquirySummaryResponseSchema, updateInquirySchema } from './inquiry.schema';

describe('inquiry schemas (#1938)', () => {
  const inquiry = {
    tenantId: 't', entityKey: 'k', entityType: 'INQUIRY',
    schoolId: 's', inquiryId: 'i',
    child: { givenName: 'Asha', familyName: 'Rai' }, gradeSought: '1',
    guardian: { name: 'Mina Rai', phone: '9800000000' }, source: 'walk_in', stage: 'inquiry',
    activityCount: 0, createdAt: 'c', createdBy: 'u', updatedAt: 'c', updatedBy: 'u', version: 1,
  };

  it('parses a stored inquiry as the response and drops the storage keys', () => {
    const parsed = inquiryResponseSchema.parse(inquiry);
    expect(parsed).not.toHaveProperty('tenantId');
    expect(parsed).not.toHaveProperty('entityKey');
    expect(parsed.stage).toBe('inquiry');
  });

  it('refuses admitted as a manual stage and needs a reason for lost', () => {
    expect(updateInquirySchema.safeParse({ stage: 'admitted', version: 1 }).success).toBe(false);
    expect(updateInquirySchema.safeParse({ stage: 'lost', version: 1 }).success).toBe(false);
    expect(updateInquirySchema.safeParse({ stage: 'lost', lostReason: 'Moved away', version: 1 }).success).toBe(true);
  });

  it('allows a null conversion rate before any inquiry ends', () => {
    expect(inquirySummaryResponseSchema.parse({ total: 0, byStage: {}, bySource: {}, followUpsDue: 0, conversionRate: null }).conversionRate).toBeNull();
  });

  it('describes the admit response as the inquiry plus the admission', () => {
    expect(admitInquiryResponseSchema.shape.inquiry).toBe(inquiryResponseSchema);
    expect(admitInquiryResponseSchema.shape.guardianPickupToConfirm.safeParse(true).success).toBe(true);
  });
});
