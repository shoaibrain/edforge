/**
 * Auto-deploy chain for the webhook bridge (DR-041 as amended by DR-058).
 * Pure logic; AWS and GitHub calls come in through `Deps`.
 *
 * 1. A PR merged into main by the allowed login, whose head has an independent
 *    reviewer's "safe to merge at <head sha>" verdict, starts a diff build of
 *    the merge commit (AUTO_CHAIN=true).
 * 2. When that diff build succeeds, every gate passed, no ALLOW_* flag is set,
 *    every stack is `noop` or `function-only` (diff-gates.py classify), main
 *    still points at that commit, no deploy build is running and the last
 *    finished deploy build succeeded, a deploy build of exactly that diff starts.
 *    Anything else waits for the owner's `/deploy run`.
 * 3. When any deploy build ends GREEN, a read-only MODE=retest build starts.
 *
 * The SSM switch `/edforge/<profile>/runner/auto-deploy` turns this on: `on`
 * runs steps 1-3, `retest` runs step 3 only, anything else (or no parameter)
 * runs nothing. It is read on every event, so turning it off takes effect at
 * once.
 */
import { parseDiffSummary, parseDeployReceipt } from './completion';
import { type BuildInfo, type Config, type Deps, type HttpResponse, normalizeStacks } from './core';

export type SwitchMode = 'on' | 'retest' | 'off';

/** The stacks an auto diff covers: every function-only change ships in these. */
export const AUTO_STACKS = 'all-basic-ordered';

const SHA_RE = /^[0-9a-f]{40}$/;
const VERDICT_RE = /\b(not safe(?: to merge)?|changes requested|safe to merge)\s+at\s+`?([0-9a-f]{7,40})\b/gi;
const DIFF_CLASS_RE = /^([a-z0-9-]+):(noop|function-only|other)$/;

export async function switchMode(cfg: Config, deps: Deps): Promise<SwitchMode> {
  const raw = (await deps.getSwitch(cfg.switchParam)).trim().toLowerCase();
  return raw === 'on' || raw === 'retest' ? raw : 'off';
}

export interface VerdictSource {
  body?: string;
  at?: string;
  authorAssociation?: string;
}

/**
 * The newest verdict that names `headSha` (7+ hex chars, prefix match) decides.
 * Only the repository owner's account can record one; reviews and comments
 * from anyone else are ignored.
 */
export function verdictFor(items: VerdictSource[], headSha: string): 'safe' | 'not-safe' | 'none' {
  const head = headSha.toLowerCase();
  let latest: { at: number; safe: boolean } | undefined;
  for (const item of items) {
    if (item.authorAssociation !== 'OWNER') continue;
    const at = Date.parse(item.at ?? '');
    for (const m of (item.body ?? '').matchAll(VERDICT_RE)) {
      if (!head.startsWith(m[2].toLowerCase())) continue;
      const safe = m[1].toLowerCase() === 'safe to merge';
      if (!latest || (Number.isFinite(at) && at >= latest.at)) latest = { at: Number.isFinite(at) ? at : 0, safe };
    }
  }
  return !latest ? 'none' : latest.safe ? 'safe' : 'not-safe';
}

export function parseDiffClass(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const token of (raw ?? '').split(';')) {
    const m = DIFF_CLASS_RE.exec(token.trim());
    if (m) out.set(m[1], m[2]);
  }
  return out;
}

interface PullRequestPayload {
  action?: string;
  repository?: { full_name?: string };
  sender?: { login?: string };
  pull_request?: {
    number?: number;
    merged?: boolean;
    merge_commit_sha?: string;
    base?: { ref?: string };
    head?: { sha?: string };
    merged_by?: { login?: string };
  };
}

type RawReview = { body?: string; submitted_at?: string; author_association?: string; commit_id?: string };
type RawComment = { body?: string; created_at?: string; updated_at?: string; author_association?: string };

async function verdictSources(cfg: Config, deps: Deps, pr: number, token: string): Promise<VerdictSource[]> {
  const [reviews, comments] = await Promise.all([
    deps.githubGet<RawReview[]>(`/repos/${cfg.repository}/pulls/${pr}/reviews?per_page=100`, token),
    deps.githubGet<RawComment[]>(`/repos/${cfg.repository}/issues/${pr}/comments?per_page=100`, token),
  ]);
  return [
    ...(reviews ?? []).map((r) => ({ body: r.body, at: r.submitted_at, authorAssociation: r.author_association })),
    ...(comments ?? []).map((c) => ({ body: c.body, at: c.updated_at ?? c.created_at, authorAssociation: c.author_association })),
  ];
}

const respond = (statusCode: number, body: string): HttpResponse => ({ statusCode, body });

/** Step 1: a merged PR. The caller has already verified the signature and delivery id. */
export async function handlePullRequest(body: string, delivery: string, cfg: Config, deps: Deps): Promise<HttpResponse> {
  let payload: PullRequestPayload;
  try {
    payload = JSON.parse(body) as PullRequestPayload;
  } catch {
    return respond(400, 'bad payload');
  }
  const pr = payload.pull_request ?? {};
  if (payload.action !== 'closed' || pr.merged !== true || pr.base?.ref !== 'main') return respond(204, '');
  if (
    payload.repository?.full_name !== cfg.repository ||
    payload.sender?.login !== cfg.allowedLogin ||
    pr.merged_by?.login !== cfg.allowedLogin
  ) {
    deps.log(`ignored merge: repository or merger not allowed (delivery ${delivery})`);
    return respond(204, '');
  }
  const number = pr.number;
  const mergeSha = (pr.merge_commit_sha ?? '').toLowerCase();
  const headSha = (pr.head?.sha ?? '').toLowerCase();
  if (typeof number !== 'number' || !SHA_RE.test(mergeSha) || !SHA_RE.test(headSha)) return respond(400, 'bad pull request');

  if ((await switchMode(cfg, deps)) !== 'on') return respond(204, '');

  const recent = await deps.getBuilds(await deps.recentBuildIds(20));
  if (recent.some((b) => b.env.TRIGGER_DELIVERY_ID === delivery)) return respond(200, 'duplicate');

  const token = await deps.getParameter(cfg.tokenParam);
  const say = async (text: string) => {
    try {
      await deps.postComment(cfg.controlIssue, text, token);
    } catch (err) {
      deps.log(`reply failed: ${(err as Error).name}`);
    }
  };

  const verdict = verdictFor(await verdictSources(cfg, deps, number, token), headSha);
  if (verdict !== 'safe') {
    await say(
      `PR #${number} merged as \`${mergeSha.slice(0, 12)}\` with no "safe to merge at ${headSha.slice(0, 7)}" verdict ` +
        `naming its head${verdict === 'not-safe' ? ' (the newest verdict says it is not safe)' : ''}. ` +
        'Not auto-deployed: deploy it by hand with `/deploy diff` when it should ship.',
    );
    return respond(200, 'no verdict');
  }

  const build = await deps.startBuild({
    sourceVersion: mergeSha,
    env: {
      PROFILE: cfg.profile,
      STACKS: AUTO_STACKS,
      MODE: 'diff',
      GIT_REF: mergeSha,
      ALLOW_IAM_CHANGES: 'false',
      ALLOW_DDB_CHANGES: 'false',
      AUTO_CHAIN: 'true',
      TRIGGER_PR: String(number),
      TRIGGER_HEAD: headSha,
      TRIGGER_DELIVERY_ID: delivery,
    },
  });
  deps.log(`auto: started diff build ${build.id} for PR ${number}`);
  await say(
    `Auto: PR #${number} merged as \`${mergeSha.slice(0, 12)}\` with a safe verdict at \`${headSha.slice(0, 7)}\`. ` +
      `Started **diff** build #${build.number ?? '?'} \`${build.id}\` · stacks \`${AUTO_STACKS}\`. ` +
      'It deploys on its own only if every stack is unchanged or function code only.',
  );
  return respond(202, 'started');
}

/** Why an auto diff build must not deploy, or null when it may. */
export async function autoDeployBlocker(build: BuildInfo, status: string, cfg: Config, deps: Deps, token: string): Promise<string | null> {
  if (status !== 'SUCCEEDED') return 'the diff build did not succeed';
  if (build.env.ALLOW_IAM_CHANGES === 'true' || build.env.ALLOW_DDB_CHANGES === 'true') return 'it allows IAM or DynamoDB changes';
  const sha = (build.resolvedSourceVersion ?? '').toLowerCase();
  if (!SHA_RE.test(sha)) return 'the diff build has no resolved commit';

  const stacks = normalizeStacks(build.env.STACKS ?? '');
  const gates = parseDiffSummary(build.exportedEnv?.DIFF_SUMMARY);
  for (const stack of stacks) {
    const gate = gates.find((g) => g.stack === stack);
    if (!gate || gate.gate !== 'pass') return `the gates did not pass for \`${stack}\``;
  }
  const classes = parseDiffClass(build.exportedEnv?.DIFF_CLASS);
  for (const stack of stacks) {
    const cls = classes.get(stack);
    if (cls !== 'noop' && cls !== 'function-only') {
      return `\`${stack}\` changes more than function code (${cls ?? 'not classified'})`;
    }
  }
  if (![...classes.values()].includes('function-only')) return 'nothing changed, so there is nothing to deploy';

  const main = await deps.githubGet<{ object?: { sha?: string } }>(`/repos/${cfg.repository}/git/ref/heads/main`, token);
  if ((main?.object?.sha ?? '').toLowerCase() !== sha) return 'main has moved past this commit (the newer merge decides)';

  const recent = (await deps.getBuilds(await deps.recentBuildIds(20)))
    .filter((b) => b.id !== build.id)
    .sort((a, b) => (b.startTimeMs ?? 0) - (a.startTimeMs ?? 0));
  if (recent.some((b) => b.env.MODE === 'deploy' && b.status === 'IN_PROGRESS')) return 'another deploy build is running';
  const lastDeploy = recent.find((b) => b.env.MODE === 'deploy' && b.status !== 'IN_PROGRESS');
  if (lastDeploy && lastDeploy.status !== 'SUCCEEDED') {
    return `the last deploy build (#${lastDeploy.number ?? '?'}) was not GREEN, so auto-deploy waits until the owner ships a GREEN one`;
  }
  return null;
}

/** EventBridge retries a failed invocation; never start the same next build twice. */
async function alreadyStarted(deps: Deps, match: (b: BuildInfo) => boolean): Promise<boolean> {
  return (await deps.getBuilds(await deps.recentBuildIds(20))).some(match);
}

/**
 * Steps 2 and 3, after a runner build's completion comment. Returns a note to
 * post under it, or undefined when there is nothing to say.
 */
export async function chainAfterBuild(
  build: BuildInfo,
  buildId: string,
  status: string,
  mode: 'diff' | 'deploy' | 'retest',
  cfg: Config,
  deps: Deps,
  token: string,
): Promise<string | undefined> {
  const sw = await switchMode(cfg, deps);

  if (mode === 'diff') {
    if (build.env.AUTO_CHAIN !== 'true') return undefined;
    if (sw !== 'on') return 'Auto-deploy is switched off, so this diff waits for the owner.';
    const blocker = await autoDeployBlocker(build, status, cfg, deps, token);
    if (blocker) return `Not auto-deployed: ${blocker}. The owner decides with the \`/deploy run\` line above.`;
    const sha = (build.resolvedSourceVersion as string).toLowerCase();
    if (await alreadyStarted(deps, (b) => b.env.MODE === 'deploy' && b.env.DIFF_BUILD_ID === buildId)) return undefined;
    const deploy = await deps.startBuild({
      sourceVersion: sha,
      env: {
        PROFILE: cfg.profile,
        STACKS: build.env.STACKS ?? AUTO_STACKS,
        MODE: 'deploy',
        GIT_REF: sha,
        DIFF_BUILD_ID: buildId,
        ALLOW_IAM_CHANGES: 'false',
        ALLOW_DDB_CHANGES: 'false',
        AUTO_CHAIN: 'true',
        ...(build.env.TRIGGER_PR ? { TRIGGER_PR: build.env.TRIGGER_PR } : {}),
        ...(build.env.TRIGGER_HEAD ? { TRIGGER_HEAD: build.env.TRIGGER_HEAD } : {}),
      },
    });
    deps.log(`auto: started deploy build ${deploy.id} from ${buildId}`);
    return `Auto-deploy started: **deploy** build #${deploy.number ?? '?'} \`${deploy.id}\` (function code only). Do not post the \`/deploy run\` line above.`;
  }

  if (mode === 'deploy') {
    const receipt = parseDeployReceipt(build.exportedEnv?.DEPLOY_RECEIPT);
    if (status !== 'SUCCEEDED' || receipt?.verdict !== 'GREEN') {
      return build.env.AUTO_CHAIN === 'true' ? 'Auto-deploy is paused until the owner ships a GREEN deploy.' : undefined;
    }
    if (sw === 'off') return undefined;
    const sha = (build.resolvedSourceVersion ?? '').toLowerCase();
    if (!SHA_RE.test(sha)) return undefined;
    if (await alreadyStarted(deps, (b) => b.env.MODE === 'retest' && b.env.RETEST_OF === buildId)) return undefined;
    const retest = await deps.startBuild({
      sourceVersion: sha,
      env: {
        PROFILE: cfg.profile,
        STACKS: build.env.STACKS ?? AUTO_STACKS,
        MODE: 'retest',
        GIT_REF: sha,
        RETEST_OF: buildId,
        ...(build.env.TRIGGER_PR ? { TRIGGER_PR: build.env.TRIGGER_PR } : {}),
      },
    });
    deps.log(`auto: started retest build ${retest.id} after ${buildId}`);
    return `Retest started: build #${retest.number ?? '?'} \`${retest.id}\` (read-only smoke + role checks on the test tenant).`;
  }

  return undefined;
}
