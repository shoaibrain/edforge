/** A bulk-printed receipt carries the payment's state, as a single one does. */
import { BulkReceiptPdfExportWorker } from './bulk-receipt-pdf-export.worker';
import { renderReceiptToPdfBuffer } from '../../payments/receipt-pdf.renderer';

jest.mock('../../payments/receipt-pdf.renderer', () => ({ renderReceiptToPdfBuffer: jest.fn() }));
jest.mock('../../invoices/invoice-pdf.renderer', () => ({ prewarmInvoiceRenderer: jest.fn() }));
jest.mock('../../payments/receipt-sources', () => ({
  loadReceiptSources: jest.fn().mockResolvedValue({ kind: 'invoice', invoice: undefined, studentIds: [] }),
}));
jest.mock('@aibrains/pdf-renderer', () => ({
  ...jest.requireActual('@aibrains/pdf-renderer'),
  mergePdfBuffers: jest.fn(async () => Buffer.from('merged')),
}));

describe('BulkReceiptPdfExportWorker', () => {
  it('prints an uncleared cheque as not cleared', async () => {
    (renderReceiptToPdfBuffer as jest.Mock).mockResolvedValue(Buffer.from('pdf'));
    const jobs = {
      markRunning: jest.fn(),
      markCompleted: jest.fn(),
      markFailed: jest.fn(),
      appendFailedInvoice: jest.fn(),
      incrementCounter: jest.fn().mockResolvedValue(undefined),
    };
    const worker = new BulkReceiptPdfExportWorker(
      jobs as any,
      { emit: jest.fn(), record: jest.fn() } as any,
      {} as any,
      {
        getCurrentTemplate: jest.fn().mockResolvedValue({ templateConfig: {} }),
        getBranding: jest.fn().mockResolvedValue({ branding: null }),
        getStudentInfo: jest.fn().mockResolvedValue(null),
        getSchoolName: jest.fn().mockResolvedValue(null),
      } as any,
      { putPdf: jest.fn(), presignedDownloadUrl: jest.fn().mockResolvedValue('url') } as any,
      { acquire: jest.fn().mockResolvedValue({ release: jest.fn() }) } as any,
      { getLimit: () => 1, acquire: jest.fn().mockResolvedValue({ release: jest.fn() }) } as any,
      {
        getClient: jest.fn(),
        getItem: jest.fn().mockResolvedValue({
          paymentId: 'payment-1',
          status: 'completed',
          clearance: 'pending',
          updatedAt: '2026-06-30T00:00:00Z',
        }),
      } as any,
      {} as any,
    );

    await worker.run('job-1', { schoolId: 'school-A', paymentIds: ['payment-1'], format: 'merged_pdf' }, {
      tenantId: 'tenant-A',
      userId: 'user-A',
      jwtToken: 'token',
    } as any);

    expect(renderReceiptToPdfBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ state: { status: 'completed', clearance: 'pending' } }),
    );
  });
});
