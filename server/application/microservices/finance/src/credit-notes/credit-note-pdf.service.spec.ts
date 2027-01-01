import { receiptDescriptor } from '@aibrains/pdf-renderer';
import { CreditNotePdfService } from './credit-note-pdf.service';
import { reactPdf } from '@app/common-utils/lazy-pdf';

const context = { tenantId: 't1', userId: 'u1', jwtToken: 'j', schoolId: 's1' } as any;

it('renders the note with its student, the bills it came off and a reference from its id', async () => {
  const note = {
    id: 'abcdef12-0000-4000-8000-000000000000', studentId: 'st1', type: 'sibling_discount', status: 'active',
    description: 'Second child', amount: 800, remainingAmount: 300, currency: 'NPR', approvedBy: 'u9',
    createdAt: '2026-11-22T04:00:00.000Z', appliedToInvoices: [{ invoiceId: 'i1', amount: 500, appliedAt: '2026-11-22T05:00:00.000Z' }],
  };
  const getUserDisplayName = jest.fn(async () => 'Ram Thapa');
  const getItem = jest.fn(async () => ({ invoiceNumber: 'INV-1', academicYear: '2026-2027' }));
  const service = new CreditNotePdfService(
    { get: async () => note, history: async () => ({ approvedBy: 'u-approver' }) } as any,
    { getClient: async () => ({}), getItem } as any,
    {
      getStudentInfo: jest.fn(async () => ({ firstName: 'Sita', lastName: 'Tamang', gradeLevel: '6', studentNumber: 'TV-1' })),
      getUserDisplayName,
      getTenantTimezone: async () => 'Asia/Kathmandu',
    } as any,
    {
      load: async () => ({
        branding: {
          schoolName: 'Test Valley School',
          principalSignatureSrc: 'principal.png',
          signatories: [{ role: 'principal', name: 'P', signatureSrc: 'signatory.png' }],
        },
        template: receiptDescriptor.defaults('GENERIC', 'en-US'),
        settings: () => ({ defaultLocale: 'en-US', defaultCurrency: 'NPR', defaultCalendarSystem: 'gregorian' }),
      }),
    } as any,
  );

  const mark = jest.fn(async () => 'https://example.test/verify/abc');
  (service as any).paperCheck = { mark };
  
  const draw = jest.spyOn(reactPdf(), 'renderToBuffer').mockResolvedValue(Buffer.from('%PDF'));

  const { buffer, reference } = await service.render('s1', note.id, context);

  // The principal may not be the approver: no signature image goes on the line.
  expect((draw.mock.calls[0][0] as any).props.data.check).toEqual({ url: 'https://example.test/verify/abc' });
  expect(mark).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'credit_note', id: note.id, number: 'CN-ABCDEF12', withdrawn: false,
    content: { number: 'CN-ABCDEF12', issuedDate: '2026-11-22', amount: 800, currency: 'NPR' },
  }), context);
  const { branding } = (draw.mock.calls[0][0] as any).props;
  expect(branding.principalSignatureSrc).toBeUndefined();
  expect(branding.signatories[0].signatureSrc).toBeUndefined();
  draw.mockRestore();

  expect(reference).toBe('CN-ABCDEF12');
  expect(buffer.subarray(0, 4).toString()).toBe('%PDF');
  expect(getItem).toHaveBeenCalledTimes(1);
  expect(getUserDisplayName).toHaveBeenCalledWith('u-approver', context);

  // A reprint after the note is cancelled must not turn its public answer back to valid.
  note.status = 'cancelled';
  jest.spyOn(reactPdf(), 'renderToBuffer').mockResolvedValueOnce(Buffer.from('%PDF'));
  await service.render('s1', note.id, context);
  expect(mark).toHaveBeenLastCalledWith(expect.objectContaining({ withdrawn: true }), context);
}, 30_000);
