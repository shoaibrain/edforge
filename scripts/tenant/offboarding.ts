/**
 * #1981 — operator command for school offboarding and data export.
 * Runbook: docs/operations/tenant-offboarding.md.
 *
 *   npx tsx scripts/tenant/offboarding.ts status  --tenant <id>
 *   npx tsx scripts/tenant/offboarding.ts start   --tenant <id> [--retention-days 30] [--by <name>] [--reason <text>]
 *                                                 [--confirm-production --confirm-name "<exact school name>"] [--execute]
 *   npx tsx scripts/tenant/offboarding.ts export  --tenant <id> [--execute]
 *   npx tsx scripts/tenant/offboarding.ts cancel  --tenant <id> [--execute]
 *   npx tsx scripts/tenant/offboarding.ts link    --tenant <id> [--hours 72]
 *   npx tsx scripts/tenant/offboarding.ts receipt --tenant <id>
 *   npx tsx scripts/tenant/offboarding.ts delete  --tenant <id>
 *
 * start, export and cancel are dry runs unless --execute is given. link
 * presigns the latest archive with the operator's own credentials (a link
 * lives at most as long as those credentials, and never past 7 days). delete
 * checks the retention gate and prints the existing offboard.ts command; the
 * deprovisioner checks the same gate again before it deletes anything.
 *
 * Needs lambda:InvokeFunction on edforge-tenant-offboarding and, for link,
 * s3:GetObject on the pdfs bucket: an operator profile.
 */
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { deletionRefusal, receiptText, type OffboardingRecord } from '../../server/lib/bootstrap-template/lambda/tenant-lifecycle/offboarding-rules';

export const FUNCTION_NAME = 'edforge-tenant-offboarding';
const COMMANDS = ['status', 'start', 'export', 'cancel', 'link', 'receipt', 'delete'] as const;
export type Command = (typeof COMMANDS)[number];
const MUTATING: readonly Command[] = ['start', 'export', 'cancel'];

export interface Args {
  command: Command;
  tenantId: string;
  execute: boolean;
  retentionDays?: number;
  by?: string;
  reason?: string;
  confirmProduction: boolean;
  confirmName?: string;
  hours: number;
}

const USAGE = 'usage: offboarding.ts <status|start|export|cancel|link|receipt|delete> --tenant <id> [options]; see the file header';

export function parseArgs(argv: string[]): Args {
  const [command, ...rest] = argv;
  if (!(COMMANDS as readonly string[]).includes(command)) throw new Error(USAGE);
  const args: Args = { command: command as Command, tenantId: '', execute: false, confirmProduction: false, hours: 72 };
  for (let i = 0; i < rest.length; i++) {
    const next = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${rest[i - 1]} needs a value`);
      return v;
    };
    switch (rest[i]) {
      case '--tenant': args.tenantId = next(); break;
      case '--execute': args.execute = true; break;
      case '--retention-days': args.retentionDays = Number(next()); break;
      case '--by': args.by = next(); break;
      case '--reason': args.reason = next(); break;
      case '--confirm-production': args.confirmProduction = true; break;
      case '--confirm-name': args.confirmName = next(); break;
      case '--hours': args.hours = Number(next()); break;
      default: throw new Error(`unknown option ${rest[i]}; ${USAGE}`);
    }
  }
  if (!args.tenantId) throw new Error(USAGE);
  if (!Number.isFinite(args.hours) || args.hours <= 0 || args.hours > 168) throw new Error('--hours must be more than 0 and at most 168 (7 days)');
  return args;
}

/** The function's input for a command that calls it. */
export function payloadFor(args: Args): Record<string, unknown> {
  const action = args.command === 'link' || args.command === 'receipt' || args.command === 'delete' ? 'status' : args.command;
  return {
    action,
    tenantId: args.tenantId,
    ...(action === 'start'
      ? {
          retentionDays: args.retentionDays,
          requestedBy: args.by,
          reason: args.reason,
          confirmProduction: args.confirmProduction || undefined,
          confirmTenantName: args.confirmName,
        }
      : {}),
  };
}

export function offboardCommand(tenantId: string): string {
  return `npx tsx scripts/tenant/offboard.ts --tenant ${tenantId} --confirm-production --execute`;
}

async function invoke(region: string, payload: Record<string, unknown>): Promise<{ ok?: boolean; refused?: string; record?: OffboardingRecord }> {
  const lambda = new LambdaClient({ region, maxAttempts: 1, requestHandler: { requestTimeout: 16 * 60_000 } });
  const res = await lambda.send(new InvokeCommand({ FunctionName: FUNCTION_NAME, Payload: Buffer.from(JSON.stringify(payload)) }));
  const body = res.Payload ? JSON.parse(Buffer.from(res.Payload).toString('utf8')) : {};
  if (res.FunctionError) throw new Error(`${FUNCTION_NAME} failed: ${body.errorMessage ?? JSON.stringify(body)}`);
  return body;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const region = process.env.AWS_REGION ?? 'ap-south-1';
  const payload = payloadFor(args);

  if (MUTATING.includes(args.command) && !args.execute) {
    console.log(JSON.stringify({ mode: 'dry-run', function: FUNCTION_NAME, payload }, null, 2));
    console.log(`dry run — add --execute to ${args.command}${args.command === 'start' ? ' (the school goes read-only at once; the export takes a few minutes)' : ''}`);
    return;
  }
  const res = await invoke(region, payload);
  if (res.ok === false) {
    console.error(`refused: ${res.refused}`);
    process.exitCode = 2;
    return;
  }
  const record = res.record;

  switch (args.command) {
    case 'link': {
      const exp = record?.export;
      if (!exp) throw new Error(`no offboarding archive for this tenant (state: ${record?.state ?? 'none'})`);
      const s3 = new S3Client({ region });
      const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: exp.bucket, Key: exp.archiveKey }), { expiresIn: Math.round(args.hours * 3600) });
      console.log(`Archive: ${exp.rows} records, ${exp.documents} documents, ${exp.bytes} bytes, SHA-256 ${exp.sha256}`);
      console.log(`Link (valid up to ${args.hours} h, or until these credentials expire):\n${url}`);
      return;
    }
    case 'receipt':
      if (!record) throw new Error('no offboarding record for this tenant');
      console.log(receiptText(record, args.tenantId));
      return;
    case 'delete': {
      const refusal = deletionRefusal(record, record?.tenantTag, new Date());
      if (refusal) {
        console.error(`not yet: ${refusal}`);
        process.exitCode = 2;
        return;
      }
      console.log('Retention gate passed. Delete the registration in AdminWeb first, then run:');
      console.log(offboardCommand(args.tenantId));
      return;
    }
    default:
      console.log(JSON.stringify(res, null, 2));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
