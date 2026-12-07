import { bulkPreviewStudentDetailSchema } from './billing-resolution.schema';

describe('bulkPreviewStudentDetailSchema', () => {
  const row = { studentId: 'stu-1', billingSource: 'standard', status: 'duplicate' };

  it('a duplicate row names the invoice and, optionally, its status', () => {
    const withStatus = bulkPreviewStudentDetailSchema.parse({
      ...row, duplicateInvoice: { invoiceId: 'inv-1', invoiceNumber: 'INV-1', status: 'draft' },
    });
    expect(withStatus.duplicateInvoice?.status).toBe('draft');
    expect(bulkPreviewStudentDetailSchema.safeParse({
      ...row, duplicateInvoice: { invoiceId: 'inv-1', invoiceNumber: 'INV-1' },
    }).success).toBe(true);
    expect(bulkPreviewStudentDetailSchema.safeParse({
      ...row, duplicateInvoice: { invoiceId: 'inv-1', invoiceNumber: 'INV-1', status: 'late' },
    }).success).toBe(false);
  });
});
