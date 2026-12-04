/**
 * Display names for payment gateways, for every text a parent or operator
 * reads: receipts, the receipt response, and ledger descriptions (which
 * statements print verbatim). Presentation-layer, so it lives here rather
 * than in shared-types.
 */
const GATEWAY_DISPLAY: Record<string, string> = {
  cash: 'Cash',
  bank_transfer: 'Bank Transfer',
  cheque: 'Cheque',
  esewa: 'eSewa',
  khalti: 'Khalti',
  fonepay: 'Fonepay',
  connectips: 'connectIPS',
  stripe: 'Card',
  card: 'Card',
};

export function gatewayDisplayName(gateway: string): string {
  return GATEWAY_DISPLAY[gateway] ?? gateway.charAt(0).toUpperCase() + gateway.slice(1);
}
