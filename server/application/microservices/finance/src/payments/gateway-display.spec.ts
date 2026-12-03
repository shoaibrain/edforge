import { gatewayDisplayName } from './gateway-display';

describe('gatewayDisplayName', () => {
  it.each([
    ['cash', 'Cash'],
    ['bank_transfer', 'Bank Transfer'],
    ['cheque', 'Cheque'],
    ['esewa', 'eSewa'],
    ['khalti', 'Khalti'],
    ['fonepay', 'Fonepay'],
    ['connectips', 'connectIPS'],
  ])('shows %s as %s', (gateway, label) => {
    expect(gatewayDisplayName(gateway)).toBe(label);
  });

  it('capitalises a gateway it does not know rather than hiding it', () => {
    expect(gatewayDisplayName('upi')).toBe('Upi');
  });
});
