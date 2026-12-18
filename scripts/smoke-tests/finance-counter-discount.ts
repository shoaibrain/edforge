/**
 * Finance counter discount smoke (#1484) — a fee-line discount given while a
 * payment is taken, its replay, and its void.
 *
 * DEV / INTERNAL TEST TENANT ONLY — never run against the pilot. It records
 * and then voids a small payment on the invoice you name; with RUN_REFUND=1 it
 * also records a second discounted payment and refunds it (that one stays).
 *
 * Usage:
 *   API_BASE_URL=…/prod TENANT_ADMIN_TOKEN=<jwt> SCHOOL_ID=<uuid> INVOICE_ID=<uuid> \
 *     [ACCOUNTANT_TOKEN=<jwt>] [RUN_REFUND=1] \
 *     npx ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/finance-counter-discount.ts
 *
 * The invoice must be issued, partially paid or overdue and have a fee line
 * with something left to discount. Prints counts and codes only.
 */
import { randomUUID } from 'crypto';
import axios, { AxiosError, AxiosInstance } from 'axios';
import { requireDevTenant } from './lib/dev-tenant-guard';

const BASE_URL = process.env.API_BASE_URL || '';
const TOKEN = process.env.TENANT_ADMIN_TOKEN || '';
const ACCOUNTANT_TOKEN = process.env.ACCOUNTANT_TOKEN || '';
const SCHOOL_ID = process.env.SCHOOL_ID || '';
const INVOICE_ID = process.env.INVOICE_ID || '';
const RUN_REFUND = process.env.RUN_REFUND === '1';

for (const [name, value] of Object.entries({ API_BASE_URL: BASE_URL, TENANT_ADMIN_TOKEN: TOKEN, SCHOOL_ID, INVOICE_ID })) {
  if (!value) {
    console.error(`${name} is required`);
    process.exit(1);
  }
}

const client = (token: string): AxiosInstance =>
  axios.create({ baseURL: BASE_URL, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: 30000 });
const admin = client(TOKEN);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function status(p: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await p;
    return { status: 200 };
  } catch (err) {
    const e = err as AxiosError<{ code?: string }>;
    return { status: e.response?.status ?? 0, code: e.response?.data?.code };
  }
}

const invoicePath = `/finance/schools/${SCHOOL_ID}/invoices/${INVOICE_ID}`;
const getInvoice = async () => (await admin.get(invoicePath)).data as any;
const money = (n: number) => Math.round(n * 100) / 100;

async function main(): Promise<void> {
  await requireDevTenant(BASE_URL, TOKEN);
  const before = await getInvoice();
  const lineItem = (before.lineItems ?? []).find(
    (l: any) => !l.isCustom && !l.agreementId && money(l.amount * l.quantity - l.discount) >= 1,
  );
  if (!lineItem) throw new Error('The invoice has no fee line with anything left to discount');
  const discount = Math.min(100, money(lineItem.amount * lineItem.quantity - lineItem.discount));
  const key = randomUUID();
  const body = {
    invoiceId: INVOICE_ID,
    amount: 1,
    gateway: 'cash',
    idempotencyKey: key,
    discounts: [{ lineItemId: lineItem.id, amount: discount }],
    discountReason: 'Smoke test counter discount',
  };

  const payment = (await admin.post(`/finance/schools/${SCHOOL_ID}/payments/manual`, body)).data as any;
  const after = await getInvoice();
  const reduction = payment.discounts?.[0]?.reduction ?? 0;
  check('payment carries its discount', payment.discounts?.length === 1 && payment.discounts[0].amount === discount);
  check('invoice total fell by the reduction', money(before.grandTotal - after.grandTotal) === money(reduction),
    `${before.grandTotal} → ${after.grandTotal}`);
  check('money applied after the discount', money(after.amountPaid - before.amountPaid) === 1);
  const line = after.lineItems.find((l: any) => l.id === lineItem.id);
  check('line discount grew by the amount', money(line.discount - lineItem.discount) === discount);

  const receipt = (await admin.get(`/finance/payments/${payment.id}/receipt`, { params: { schoolId: SCHOOL_ID } }).catch(() => ({ data: null }))).data;
  if (receipt) check('receipt lists the discount', receipt.discounts?.length === 1);

  const replay = (await admin.post(`/finance/schools/${SCHOOL_ID}/payments/manual`, body)).data as any;
  check('same key replays the same payment', replay.id === payment.id);
  const reuse = await status(admin.post(`/finance/schools/${SCHOOL_ID}/payments/manual`, {
    ...body, discounts: [{ lineItemId: lineItem.id, amount: money(discount / 2) }],
  }));
  check('same key with another discount is refused', reuse.status === 409 && reuse.code === 'IDEMPOTENCY_KEY_REUSED', `${reuse.status} ${reuse.code ?? ''}`);

  if (ACCOUNTANT_TOKEN) {
    const refused = await status(client(ACCOUNTANT_TOKEN).post(`/finance/schools/${SCHOOL_ID}/payments/manual`, { ...body, idempotencyKey: randomUUID() }));
    check('an Accountant is refused', refused.status === 403 && refused.code === 'APPROVER_REQUIRED', `${refused.status} ${refused.code ?? ''}`);
  }
  const custom = (before.lineItems ?? []).find((l: any) => l.isCustom || l.agreementId);
  if (custom) {
    const ineligible = await status(admin.post(`/finance/schools/${SCHOOL_ID}/payments/manual`, {
      ...body, idempotencyKey: randomUUID(), discounts: [{ lineItemId: custom.id, amount: 1 }],
    }));
    check('a custom or agreement line is refused', ineligible.status === 400 && ineligible.code === 'DISCOUNT_LINE_NOT_ELIGIBLE');
  }

  await admin.post(`/finance/schools/${SCHOOL_ID}/payments/${payment.id}/void`, { reason: 'Smoke test void' });
  const restored = await getInvoice();
  check('void restores the total', money(restored.grandTotal) === money(before.grandTotal));
  check('void restores what is due', money(restored.amountDue) === money(before.amountDue));
  check('void restores the line', money(restored.lineItems.find((l: any) => l.id === lineItem.id).discount) === money(lineItem.discount));

  if (RUN_REFUND) {
    const second = (await admin.post(`/finance/schools/${SCHOOL_ID}/payments/manual`, { ...body, idempotencyKey: randomUUID() })).data as any;
    await admin.post(`/finance/schools/${SCHOOL_ID}/payments/${second.id}/refund`, { amount: 1, reason: 'Smoke test refund', idempotencyKey: randomUUID() });
    const refunded = await getInvoice();
    check('refund returns money only; the discount stays', money(before.grandTotal - refunded.grandTotal) === money(second.discounts[0].reduction));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  const e = err as AxiosError<{ code?: string; message?: string }>;
  console.error('smoke aborted:', e.response?.status ?? '', e.response?.data?.code ?? e.message);
  process.exit(1);
});
