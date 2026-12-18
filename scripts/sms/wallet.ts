/**
 * #1933 (C2.3) — the owner records a school's SMS top-up. The school pays
 * EdForge first (cash, bank transfer or cheque); EdForge never fronts credit.
 *
 *   npx tsx scripts/sms/wallet.ts balance <tenantId>
 *   npx tsx scripts/sms/wallet.ts ledger <tenantId> [--limit 50]
 *   npx tsx scripts/sms/wallet.ts top-up <tenantId> --amount-npr 1500 --method cash|bank|cheque|other --reference "<payment ref>" --actor <name>
 *
 * A payment reference records one top-up only (a repeat is refused). Amounts
 * are rupees with at most two decimals; the wallet keeps whole paisa.
 * `--actor` is a short name, never an e-mail address. Needs read and write on
 * the academics table (an operator profile). The wallet is used only where
 * `acadSmsWallet` is on.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import {
  paisaFromNpr, SMS_WALLET_ENTRY_PREFIX, SMS_WALLET_KEY, topUpItems,
} from '../../server/application/microservices/academics/src/messaging/sms-wallet-rules';

export const ACADEMICS_TABLE = 'edforge-academics-basic';
const METHODS = ['cash', 'bank', 'cheque', 'other'] as const;
type Method = (typeof METHODS)[number];

export type WalletCommand =
  | { action: 'balance'; tenantId: string }
  | { action: 'ledger'; tenantId: string; limit: number }
  | { action: 'top-up'; tenantId: string; amountPaisa: number; method: Method; reference: string; actor: string };

const USAGE = [
  'usage: wallet.ts balance <tenantId>',
  '     | ledger <tenantId> [--limit N]',
  '     | top-up <tenantId> --amount-npr N --method cash|bank|cheque|other --reference "<ref>" --actor <name>',
].join('\n');

export function parseArgs(argv: string[]): WalletCommand {
  const [action, ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[++i] ?? '';
    else positional.push(rest[i]);
  }
  const tenantId = positional[0];
  if (!tenantId) throw new Error(USAGE);
  if (action === 'balance') return { action, tenantId };
  if (action === 'ledger') {
    const limit = flags.limit ?? '50';
    if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 500) throw new Error(USAGE);
    return { action, tenantId, limit: Number(limit) };
  }
  if (action === 'top-up') {
    const { method, reference, actor } = flags;
    if (!flags['amount-npr'] || !reference || !actor || !(METHODS as readonly string[]).includes(method)) throw new Error(USAGE);
    if (!/^[A-Za-z0-9._ -]{2,40}$/.test(actor)) throw new Error('actor must be a short name, never an e-mail address');
    return { action, tenantId, amountPaisa: paisaFromNpr(flags['amount-npr']), method: method as Method, reference, actor };
  }
  throw new Error(USAGE);
}

export const npr = (paisa: number) => `NPR ${(paisa / 100).toFixed(2)}`;

export async function run(ddb: { send(c: unknown): Promise<any> }, cmd: WalletCommand, now = new Date(), newId = randomUUID): Promise<unknown> {
  const balance = async () => {
    const row = (await ddb.send(new GetCommand({ TableName: ACADEMICS_TABLE, Key: { tenantId: cmd.tenantId, entityKey: SMS_WALLET_KEY }, ConsistentRead: true }))).Item;
    const paisa = (row?.balancePaisa as number | undefined) ?? 0;
    return { tenantId: cmd.tenantId, balancePaisa: paisa, balance: npr(paisa) };
  };
  if (cmd.action === 'balance') return balance();
  if (cmd.action === 'ledger') {
    const out = await ddb.send(new QueryCommand({
      TableName: ACADEMICS_TABLE,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      ExpressionAttributeValues: { ':t': cmd.tenantId, ':p': SMS_WALLET_ENTRY_PREFIX },
      Limit: cmd.limit,
    }));
    return ((out.Items ?? []) as Record<string, any>[]).map((e) => ({
      at: e.at, kind: e.kind, amount: npr(e.amountPaisa), ...(e.reference && { reference: e.reference }), ...(e.sendId && { sendId: e.sendId, messages: e.messages, segments: e.segments }), by: e.by,
    }));
  }
  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: topUpItems(ACADEMICS_TABLE, cmd.tenantId, { amountPaisa: cmd.amountPaisa, reference: cmd.reference, method: cmd.method }, now.toISOString(), newId(), cmd.actor) as never,
    }));
  } catch (e) {
    const reasons = (e as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
    if (reasons?.[2]?.Code === 'ConditionalCheckFailed') throw new Error(`payment reference "${cmd.reference}" is already recorded for this school; nothing was added`);
    throw e;
  }
  return { toppedUp: npr(cmd.amountPaisa), ...(await balance()) };
}

async function main(): Promise<void> {
  const cmd = parseArgs(process.argv.slice(2));
  console.log(JSON.stringify(await run(DynamoDBDocumentClient.from(new DynamoDBClient({})), cmd), null, 2));
}

if (require.main === module) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
