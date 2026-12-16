/**
 * Auto-deploy chain for the webhook bridge (DR-041 as amended by DR-058).
 * Pure logic; AWS and GitHub calls come in through `Deps`.
 *
 * 1. A PR merged into main by the allowed login, whose head has an independent
 *    reviewer's "safe to merge at <head sha>" verdict, starts a diff build of
 *    the merge commit (AUTO_CHAIN=true).
 * 2. When that diff build succeeds, every gate passed, no ALLOW_* flag is set,
 *    every stack is `noop` or `function-only` (diff-gates.py classify), main
 *    still points at that commit, no deploy build is running, the last
 *    finished deploy build succeeded, and every commit since that deploy
 *    belongs to a merged PR whose head has a safe verdict, a deploy build of
 *    exactly that diff starts.
 *    Anything else waits for the owner's `/deploy run`.
 * 3. When any deploy build ends GREEN, a read-only MODE=retest build starts.
 *
 * The SSM switch `/edforge/<profile>/runner/auto-deploy` turns this on: `on`
 * runs steps 1-3, `retest` runs step 3 only, anything else (or no parameter)
 * runs nothing. It is read on every event, so turning it off takes effect at
 * once.
 */
import { parseDiffSummary, parseDeployReceipt, parseRetestReceipt } from './completion';
import { type BuildInfo, type Config, type Deps, type HttpResponse, normalizeStacks } from './core';

export type SwitchMode = 'on' | 'retest' | 'off';

/** The stacks an auto diff covers: every function-only change ships in these. */
export const AUTO_STACKS = 'all-basic-ordered';

const SHA_RE = /^[0-9a-f]{40}$/;
// "safe to merge at <sha>", "SAFE-TO-MERGE at head <sha>", "NOT SAFE at <sha>", "changes requested at <sha>".
const VERDICT_RE = /\b(not[ -]safe(?:[ -]to[ -]merge)?|changes[ -]requested|safe[ -]to[ -]merge)\s+at\s+(?:head\s+)?`?([0-9a-f]{7,40})\b/gi;
/** Builds read when looking for the last GREEN deploy (BatchGetBuilds takes at most 100). */
const HISTORY = 50;
/** More commits than this since the last GREEN deploy always wait for the owner. */
const MAX_UNDEPLOYED_COMMITS = 50;
/** A newer retest inside this window covers a deploy: bursts of merges share one retest. */
const RETEST_COOLDOWN_MS = 60 * 60 * 1000;
/** Files a merge can change without changing anything the runner deploys (docs, tests, repo metadata). */
const NON_DEPLOY_RE = /(^|\/)(__tests__\/|[^/]+\.(spec|test)\.[jt]sx?$)|^docs\/|^\.github\/|\.md$|^(LICENSE|NOTICE)$/;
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
    if ((item.body ?? '').includes('ci-gate-failures')) continue;
    const at = Date.parse(item.at ?? '');
    for (const m of (item.body ?? '').matchAll(VERDICT_RE)) {
      if (!head.startsWith(m[2].toLowerCase())) continue;
      const safe = m[1].toLowerCase().replace(/-/g, ' ') === 'safe to merge';
      if (!latest || (Number.isFinite(at) && at >= latest.at)) latest = { at: Number.isFinite(at) ? at : 0, safe };
    }
  }
  return !latest ? 'none' : latest.safe ? 'safe' : 'not-safe';
}

/** True when every file a PR changed is documentation, tests or repo metadata. Unknown or paged lists are not. */
export function changesNothingDeployable(files: Array<{ filename?: string }> | undefined): boolean {
  if (!files || files.length === 0 || files.length >= 100) return false;
  return files.every((f) => typeof f.filename === 'string' && NON_DEPLOY_RE.test(f.filename));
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

const PUBLISHED_MANIFESTS = ['packages/shared-types/package.json', 'packages/pdf-renderer/package.json'];

/**
 * A merged PR that changes the shared-types or pdf-renderer package.json starts a MODE=publish
 * build of the merge commit, whatever the auto-deploy switch says: publishing
 * deploys nothing, and the build publishes only a version the registry lacks.
 * Failures are logged and never block the auto-deploy chain.
 */
async function startSharedTypesPublish(number: number, mergeSha: string, delivery: string, cfg: Config, deps: Deps): Promise<void> {
  let token = '';
  let wanted = false;
  try {
    token = await deps.getParameter(cfg.tokenParam);
    const files = await deps.githubGet<Array<{ filename?: string }>>(
      `/repos/${cfg.repository}/pulls/${number}/files?per_page=100`,
      token,
    );
    if (!(files ?? []).some((f) => PUBLISHED_MANIFESTS.includes(f.filename ?? ''))) return;
    wanted = true;
    const recent = await deps.getBuilds(await deps.recentBuildIds(20));
    if (recent.some((b) => b.env.MODE === 'publish' && b.env.TRIGGER_DELIVERY_ID === delivery)) return;
    const build = await deps.startBuild({
      sourceVersion: mergeSha,
      env: {
        PROFILE: cfg.profile,
        STACKS: AUTO_STACKS,
        MODE: 'publish',
        GIT_REF: mergeSha,
        TRIGGER_PR: String(number),
        TRIGGER_DELIVERY_ID: delivery,
      },
    });
    deps.log(`publish: started build ${build.id} for PR ${number}`);
  } catch (err) {
    const name = (err as Error).name;
    deps.log(`publish: PR ${number} not started (${name})`);
    if (!wanted || !token) return;
    const busy = name === 'AccountLimitExceededException';
    try {
      await deps.postComment(
        number,
        `PR #${number} changes a published package version but its publish build did not start (${busy ? 'another runner build is still running' : `an unexpected ${name} error`}). ` +
          '`@aibrains/shared-types` or `@aibrains/pdf-renderer` was **not** published, so nothing may pin that version. ' +
          'Once the runner is idle, merge a no-op version bump of that package to try again.',
        token,
      );
    } catch (replyErr) {
      deps.log(`publish: reply failed (${(replyErr as Error).name})`);
    }
  }
}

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

  await startSharedTypesPublish(number, mergeSha, delivery, cfg, deps);

  if ((await switchMode(cfg, deps)) !== 'on') return respond(204, '');

  let token = '';
  const say = async (text: string) => {
    if (!token) return;
    try {
      await deps.postComment(cfg.controlIssue, text, token);
    } catch (err) {
      deps.log(`reply failed: ${(err as Error).name}`);
    }
  };

  try {
    const [recent, fetchedToken] = await Promise.all([
      deps.getBuilds(await deps.recentBuildIds(20)),
      deps.getParameter(cfg.tokenParam),
    ]);
    token = fetchedToken;
    if (recent.some((b) => b.env.TRIGGER_DELIVERY_ID === delivery)) return respond(200, 'duplicate');

    const verdict = verdictFor(await verdictSources(cfg, deps, number, token), headSha);
    if (verdict !== 'safe') {
      await say(
        `PR #${number} merged as \`${mergeSha.slice(0, 12)}\` with no "safe to merge at ${headSha.slice(0, 7)}" verdict ` +
          `naming its head${verdict === 'not-safe' ? ' (the newest verdict says it is not safe)' : ''}. ` +
          'Not auto-deployed: deploy it by hand with `/deploy diff` when it should ship.',
      );
      return respond(200, 'no verdict');
    }

    const files = await deps
      .githubGet<Array<{ filename?: string }>>(`/repos/${cfg.repository}/pulls/${number}/files?per_page=100`, token)
      .catch(() => undefined);
    if (changesNothingDeployable(files)) {
      await say(
        `PR #${number} merged as \`${mergeSha.slice(0, 12)}\` and changes only docs, tests or repo metadata, so no diff build was started (nothing to deploy).`,
      );
      return respond(200, 'nothing to deploy');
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
  } catch (err) {
    const reason = describeFailure(err);
    deps.log(`auto: PR ${number} failed (${reason.log})`);
    await say(
      `PR #${number} merged as \`${mergeSha.slice(0, 12)}\`, but auto-deploy could not start: ${reason.text}. ` +
        'Nothing was deployed. Deploy it by hand with `/deploy diff` when it should ship.',
    );
    return respond(200, 'failed');
  }
}

/** A short, secret-free reason for a failed auto start (GitHub statuses are public; AWS messages are not logged). */
function describeFailure(err: unknown): { log: string; text: string } {
  const name = (err as Error)?.name ?? 'Error';
  const github = /^GitHub read failed with (\d{3})$/.exec((err as Error)?.message ?? '');
  if (github) {
    return {
      log: `GitHub read ${github[1]}`,
      text: `GitHub refused the bot's read of the PR (HTTP ${github[1]}); check that its token has Pull requests: read and Contents: read`,
    };
  }
  if (name === 'AccountLimitExceededException') {
    return {
      log: name,
      text: 'another runner build is still running (the runner takes one build at a time). Once it finishes, post `/deploy diff all-basic-ordered main`',
    };
  }
  return { log: name, text: `an unexpected ${name} error (see the webhook function's log)` };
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

  const recent = (await deps.getBuilds(await deps.recentBuildIds(HISTORY)))
    .filter((b) => b.id !== build.id)
    .sort((a, b) => (b.startTimeMs ?? 0) - (a.startTimeMs ?? 0));
  if (recent.some((b) => b.env.MODE === 'deploy' && b.status === 'IN_PROGRESS')) return 'another deploy build is running';
  const lastDeploy = recent.find((b) => b.env.MODE === 'deploy' && b.status !== 'IN_PROGRESS');
  if (!lastDeploy) return `no deploy build in the last ${HISTORY} runner builds to compare against`;
  if (lastDeploy.status !== 'SUCCEEDED') {
    return `the last deploy build (#${lastDeploy.number ?? '?'}) was not GREEN, so auto-deploy waits until the owner ships a GREEN one`;
  }
  const lastRetest = recent.find((b) => b.env.MODE === 'retest' && b.status !== 'IN_PROGRESS');
  if (lastRetest && (lastRetest.startTimeMs ?? 0) > (lastDeploy.startTimeMs ?? 0) && !retestGreen(lastRetest)) {
    return `the last retest (#${lastRetest.number ?? '?'}) was not GREEN, so auto-deploy waits until the owner ships a GREEN deploy`;
  }
  const baseline = baselineDeploy(recent);
  if (!baseline) return `no GREEN deploy of each of ${AUTO_STACKS_LABEL} in the last ${HISTORY} runner builds to compare against`;
  return unreviewedSince(baseline, sha, cfg, deps, token);
}

function retestGreen(b: BuildInfo): boolean {
  return b.status === 'SUCCEEDED' && parseRetestReceipt(b.exportedEnv?.RETEST_RECEIPT)?.verdict === 'GREEN';
}

const AUTO_STACKS_LABEL = '`shared-infra-stack` and `tenant-template-stack-basic`';

/**
 * The baseline for "every commit since has a safe verdict": for each stack the
 * auto chain deploys, that stack's own newest GREEN deploy; the oldest of those
 * decides, so a deploy of other stacks (say analytics only) never hides
 * commits that are still undeployed in a stack the chain would ship. Undefined
 * when a stack has no GREEN deploy in the history window.
 */
function baselineDeploy(builds: BuildInfo[]): BuildInfo | undefined {
  const perStack: BuildInfo[] = [];
  for (const stack of normalizeStacks(AUTO_STACKS)) {
    const newest = builds.find((b) => {
      if (b.env.MODE !== 'deploy' || b.status !== 'SUCCEEDED') return false;
      try {
        return normalizeStacks(b.env.STACKS ?? '').includes(stack);
      } catch {
        return false;
      }
    });
    if (!newest) return undefined;
    perStack.push(newest);
  }
  return perStack.reduce((oldest, b) => ((b.startTimeMs ?? 0) < (oldest.startTimeMs ?? 0) ? b : oldest));
}

type RawPull = { number?: number; merged_at?: string | null; base?: { ref?: string }; head?: { sha?: string } };

/**
 * Every commit between the last GREEN deploy and `sha` must belong to a PR
 * merged into main whose head has a safe verdict, so an unreviewed earlier
 * commit cannot ride along with a reviewed one.
 */
async function unreviewedSince(lastDeploy: BuildInfo, sha: string, cfg: Config, deps: Deps, token: string): Promise<string | null> {
  const base = (lastDeploy.resolvedSourceVersion ?? '').toLowerCase();
  if (!SHA_RE.test(base)) return 'the last GREEN deploy has no resolved commit';
  if (base === sha) return null;
  const cmp = await deps.githubGet<{ status?: string; total_commits?: number; commits?: Array<{ sha?: string }> }>(
    `/repos/${cfg.repository}/compare/${base}...${sha}`,
    token,
  );
  if (cmp?.status !== 'ahead') return 'this commit is not ahead of the last GREEN deploy';
  const commits = (cmp.commits ?? []).map((c) => (c.sha ?? '').toLowerCase());
  if (!cmp.total_commits || cmp.total_commits > MAX_UNDEPLOYED_COMMITS || commits.length !== cmp.total_commits) {
    return `${cmp.total_commits ?? 0} commits since the last GREEN deploy; more than ${MAX_UNDEPLOYED_COMMITS} wait for the owner`;
  }
  const verdicts = new Map<number, boolean>();
  for (const commit of commits) {
    const pulls = await deps.githubGet<RawPull[]>(`/repos/${cfg.repository}/commits/${commit}/pulls`, token);
    let covered = false;
    for (const pr of (pulls ?? []).filter((p) => p.merged_at && p.base?.ref === 'main' && typeof p.number === 'number')) {
      const number = pr.number as number;
      if (!verdicts.has(number)) {
        const head = (pr.head?.sha ?? '').toLowerCase();
        verdicts.set(number, SHA_RE.test(head) && verdictFor(await verdictSources(cfg, deps, number, token), head) === 'safe');
      }
      if (verdicts.get(number)) covered = true;
    }
    if (!covered) return `commit \`${commit.slice(0, 12)}\` since the last GREEN deploy has no merged PR with a safe verdict on its head`;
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
  mode: 'diff' | 'deploy' | 'retest' | 'publish' | 'inspect',
  cfg: Config,
  deps: Deps,
  token: string,
): Promise<string | undefined> {
  if (mode === 'publish' || mode === 'inspect') return undefined;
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
    const lately = await deps.getBuilds(await deps.recentBuildIds(20));
    if (lately.some((b) => b.env.MODE === 'retest' && b.env.RETEST_OF === buildId)) return undefined;
    const covering = lately.find(
      (b) =>
        b.env.MODE === 'retest' &&
        deps.now() - (b.startTimeMs ?? 0) < RETEST_COOLDOWN_MS &&
        (b.status === 'IN_PROGRESS' || retestGreen(b)),
    );
    if (covering) {
      return `Retest skipped: retest build #${covering.number ?? '?'} started within the last hour, and the next retest covers this deploy too.`;
    }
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

  if (mode === 'retest') {
    const receipt = parseRetestReceipt(build.exportedEnv?.RETEST_RECEIPT);
    if (sw === 'on' && status === 'SUCCEEDED' && receipt?.verdict === 'GREEN') return catchUp(cfg, deps, token);
  }

  return undefined;
}

/**
 * A merge that arrives while a runner build is running cannot start its own
 * diff (the project runs one build at a time). When a GREEN retest ends the
 * chain, this starts the diff for main if it is ahead of the last GREEN
 * deploy and every commit since has a safe verdict. The same gates apply to
 * the diff it starts; nothing is stored between events.
 */
export async function catchUp(cfg: Config, deps: Deps, token: string): Promise<string | undefined> {
  const main = await deps.githubGet<{ object?: { sha?: string } }>(`/repos/${cfg.repository}/git/ref/heads/main`, token);
  const sha = (main?.object?.sha ?? '').toLowerCase();
  if (!SHA_RE.test(sha)) return undefined;

  const recent = (await deps.getBuilds(await deps.recentBuildIds(HISTORY))).sort((a, b) => (b.startTimeMs ?? 0) - (a.startTimeMs ?? 0));
  if (recent.some((b) => b.status === 'IN_PROGRESS')) return undefined;
  const lastDeploy = recent.find((b) => b.env.MODE === 'deploy');
  if (!lastDeploy || lastDeploy.status !== 'SUCCEEDED') return undefined;
  const baseline = baselineDeploy(recent);
  if (!baseline) return undefined;
  if ((baseline.resolvedSourceVersion ?? '').toLowerCase() === sha) return undefined;
  if (recent.some((b) => b.env.MODE === 'diff' && b.env.AUTO_CHAIN === 'true' && (b.env.GIT_REF ?? '').toLowerCase() === sha)) return undefined;

  const blocker = await unreviewedSince(baseline, sha, cfg, deps, token);
  if (blocker) {
    return `Main (\`${sha.slice(0, 12)}\`) is ahead of the last GREEN deploy but was not auto-deployed: ${blocker}. Deploy it by hand with \`/deploy diff all-basic-ordered main\` when it should ship.`;
  }
  const build = await deps.startBuild({
    sourceVersion: sha,
    env: {
      PROFILE: cfg.profile,
      STACKS: AUTO_STACKS,
      MODE: 'diff',
      GIT_REF: sha,
      ALLOW_IAM_CHANGES: 'false',
      ALLOW_DDB_CHANGES: 'false',
      AUTO_CHAIN: 'true',
    },
  });
  deps.log(`auto: catch-up started diff build ${build.id} for main`);
  return (
    `Catch-up: main (\`${sha.slice(0, 12)}\`) is ahead of the last GREEN deploy and every commit since has a safe verdict. ` +
    `Started **diff** build #${build.number ?? '?'} \`${build.id}\` · stacks \`${AUTO_STACKS}\`. ` +
    'It deploys on its own only if every stack is unchanged or function code only.'
  );
}
