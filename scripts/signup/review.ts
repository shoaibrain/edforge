/**
 * #1958 — the owner's review of GENERIC sign-ups (a PABSON school with an IEMIS
 * code is approved on e-mail verification; any other school waits here).
 *
 *   npx tsx scripts/signup/review.ts list
 *   npx tsx scripts/signup/review.ts approve <signupId> --actor <name>
 *   npx tsx scripts/signup/review.ts reject <signupId> --actor <name> --reason "<why>"
 *
 * Invokes the `edforge-signup-worker` function directly; approval takes a
 * trial slot and starts provisioning, rejection drops the contact e-mail and
 * lets the e-mail sign up again after 30 days. Each decision writes an audit
 * row beside the request. `--actor` is a short name, never an e-mail address.
 * Needs lambda:InvokeFunction on that function (an operator profile).
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

export const WORKER_FUNCTION = 'edforge-signup-worker';

export type ReviewPayload =
  | { action: 'list' }
  | { action: 'approve'; signupId: string; actor: string }
  | { action: 'reject'; signupId: string; actor: string; reason: string };

const USAGE = 'usage: review.ts list | approve <signupId> --actor <name> | reject <signupId> --actor <name> --reason "<why>"';

export function parseArgs(argv: string[]): ReviewPayload {
  const [action, signupId] = argv;
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] ?? '' : '';
  };
  if (action === 'list') return { action };
  if ((action === 'approve' || action === 'reject') && signupId && !signupId.startsWith('--')) {
    const actor = flag('--actor');
    if (!actor) throw new Error(USAGE);
    if (action === 'approve') return { action, signupId, actor };
    const reason = flag('--reason');
    if (!reason) throw new Error(USAGE);
    return { action, signupId, actor, reason };
  }
  throw new Error(USAGE);
}

export async function invoke(client: Pick<LambdaClient, 'send'>, payload: ReviewPayload): Promise<unknown> {
  const out = await client.send(new InvokeCommand({
    FunctionName: WORKER_FUNCTION,
    Payload: new TextEncoder().encode(JSON.stringify(payload)),
  }));
  const body = out.Payload ? JSON.parse(new TextDecoder().decode(out.Payload)) : null;
  if (out.FunctionError) throw new Error(`worker error: ${body?.errorMessage ?? out.FunctionError}`);
  return body;
}

async function main(): Promise<void> {
  const result = await invoke(new LambdaClient({}), parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
