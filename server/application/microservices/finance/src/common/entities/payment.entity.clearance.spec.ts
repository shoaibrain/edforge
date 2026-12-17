import { createPaymentEntity } from './payment.entity';
import { paymentEntityToDto } from '../mappers/payment.mapper';

const base = {
  invoiceId: 'inv-1', studentAccountId: 'acct-1', studentId: 'stu-1', amount: 100, currency: 'NPR', gateway: 'cheque' as const,
};

describe('payment clearance (#1505)', () => {
  it('a payment carries no clearance unless one is asked for', () => {
    const e = createPaymentEntity('t', 's', base, 'u');
    expect('clearance' in e).toBe(false);
    expect('clearance' in paymentEntityToDto(e)).toBe(false);
  });

  it('a cheque recorded with the switch on starts pending and the response says so', () => {
    const e = createPaymentEntity('t', 's', { ...base, clearance: 'pending' }, 'u');
    expect(e.clearance).toBe('pending');
    expect(paymentEntityToDto(e)).toMatchObject({ clearance: 'pending' });
  });
});
