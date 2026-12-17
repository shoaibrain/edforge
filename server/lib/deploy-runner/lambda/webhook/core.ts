/**
 * GitHub issue comment → edforge-deploy-runner build. Pure logic; the AWS and
 * GitHub calls come in through `Deps` so every check is unit-testable.
 *
 * A request starts a build only when ALL of these hold:
 *  - X-Hub-Signature-256 is a valid HMAC-SHA256 of the raw body (constant-time compare)
 *  - X-GitHub-Event is issue_comment and the action is "created"
 *  - the repository, comment author and sender match the configured repo and login,
 *    and the author is the repository OWNER
 *  - the comment is on the control issue and is younger than MAX_COMMENT_AGE_SECONDS
 *  - this delivery id has not already started a build
 *  - the first line is a well-formed /deploy command for allowlisted stacks
 *
 * `/deploy run` starts a deploy pinned to the diff build's resolved commit, with
 * its stacks and ALLOW_* flags; the runner's own diff-first gate checks it again.
 *
 * An agent trigger (handleAgentTrigger) is a direct, IAM-authenticated invoke of
 * this function from the dedicated trigger user. It can start a read-only `diff`
 * of `main` for allowlisted stacks, a read-only `inspect`, and (DR-059) a `run`
 * only inside the owner's signed `/deploy approve` and only for a function-code-only
 * diff that passes every auto-deploy gate. Never the IAM or DynamoDB allow flags.
 *
 * A `pull_request` event (merged into main) goes to the auto-deploy chain in
 * auto.ts, after the same signature and delivery checks.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { autoDeployBlocker, handlePullRequest } from './auto';

export interface Config {
  projectName: string;
  profile: string;
  repository: string;
  allowedLogin: string;
  controlIssue: number;
  secretParam: string;
  tokenParam: string;
  /** SSM switch for the auto-deploy chain (auto.ts): on | retest | off. */
  switchParam: string;
  maxCommentAgeSeconds: number;
}

export interface HttpRequest {
  method: string;
  headers: Record<string, string | undefined>;
  body: string;
}

export interface HttpResponse {
  statusCode: number;
  body: string;
}

export interface BuildPhaseInfo {
  phaseType?: string;
  phaseStatus?: string;
  durationInSeconds?: number;
}

export interface BuildInfo {
  id: string;
  number?: number;
  projectName?: string;
  status?: string;
  resolvedSourceVersion?: string;
  startTimeMs?: number;
  endTimeMs?: number;
  env: Record<string, string>;
  exportedEnv?: Record<string, string>;
  phases?: BuildPhaseInfo[];
  logRef?: { group: string; stream: string };
}

export interface StartBuildInput {
  sourceVersion: string;
  env: Record<string, string>;
  /** CodeBuild compute override; unset keeps the project's MEDIUM. */
  computeType?: string;
}

/** Inspect builds only run the AWS CLI and python, so they use the cheapest machine. */
export const INSPECT_COMPUTE_TYPE = 'BUILD_GENERAL1_SMALL';
/** An inspect of the same check that succeeded this recently is reused instead of re-run. */
export const INSPECT_REUSE_MS = 10 * 60_000;

const isQueued = (b: BuildInfo): boolean =>
  b.status === 'IN_PROGRESS'
  && (b.phases ?? []).length > 0
  && (b.phases ?? []).every((p) => p.phaseType === 'SUBMITTED' || p.phaseType === 'QUEUED');

/** A build that already answers this inspect: same check, running, or succeeded within INSPECT_REUSE_MS. */
export function inspectTwin(recent: BuildInfo[], check: string, nowMs: number): BuildInfo | undefined {
  return recent.find(
    (b) =>
      b.env.MODE === 'inspect'
      && b.env.INSPECT_CHECK === check
      && (b.status === 'IN_PROGRESS' || (b.status === 'SUCCEEDED' && (b.startTimeMs ?? 0) > nowMs - INSPECT_REUSE_MS)),
  );
}

/**
 * A diff build that already answers this diff: same stacks, ref and allow flags, and either still queued (it
 * resolves the ref when it starts, so a second one diffs the same commit) or, for a pinned commit, still running.
 * A finished diff is never reused: it compares against what was deployed then, and a deploy may have run since.
 */
export function diffTwin(
  recent: BuildInfo[],
  command: { ref: string; stacks: string; allowIam: boolean; allowDdb: boolean },
): BuildInfo | undefined {
  const pinned = /^[0-9a-f]{40}$/.test(command.ref);
  const stacks = normalizeStacks(command.stacks).join(',');
  return recent.find(
    (b) =>
      b.env.MODE === 'diff'
      && b.env.GIT_REF === command.ref
      && normalizeStacks(b.env.STACKS ?? '').join(',') === stacks
      && b.env.ALLOW_IAM_CHANGES === String(command.allowIam)
      && b.env.ALLOW_DDB_CHANGES === String(command.allowDdb)
      && (isQueued(b) || (pinned && b.status === 'IN_PROGRESS')),
  );
}

export interface Deps {
  getParameter(name: string): Promise<string>;
  /** Uncached read of an SSM parameter; '' when it does not exist. */
  getSwitch(name: string): Promise<string>;
  /** Writes an owner-approval record. Only the webhook function's role may write under the approvals prefix. */
  putRecord(name: string, value: string): Promise<void>;
  githubGet<T>(path: string, token: string): Promise<T>;
  startBuild(input: StartBuildInput): Promise<BuildInfo>;
  getBuilds(ids: string[]): Promise<BuildInfo[]>;
  recentBuildIds(limit: number): Promise<string[]>;
  /** Last raw log lines of a build (newest last); unset where logs cannot be read. */
  getLogTail?(build: BuildInfo, maxLines: number): Promise<string[]>;
  postComment(issue: number, body: string, token: string): Promise<void>;
  now(): number;
  log(message: string): void;
}

// Keep in step with ALLOWED_STACKS / normalize_stacks in scripts/deploy/codebuild-run.sh;
// the runner validates again in preflight.
export const ALLOWED_STACKS = [
  'shared-infra-stack',
  'tenant-template-stack-basic',
  'analytics-stack',
  'core-appplane-stack',
];
const PRESETS: Record<string, string[]> = {
  'all-basic-ordered': ['shared-infra-stack', 'tenant-template-stack-basic'],
  identity: ['tenant-template-stack-basic'],
  academics: ['tenant-template-stack-basic'],
  finance: ['tenant-template-stack-basic'],
  'tenant-basic': ['tenant-template-stack-basic'],
};

const DIFF_RE =
  /^\/deploy diff (?<stacks>[a-z0-9,-]+)(?: (?<ref>[A-Za-z0-9._/][A-Za-z0-9._/-]*))?(?<flags>(?: --allow-(?:iam|ddb)-changes)*)$/;
const RUN_RE = /^\/deploy run (?<stacks>[a-z0-9,-]+) (?<id>[A-Za-z0-9._-]+:[A-Za-z0-9-]+)$/;
const APPROVE_RE = /^\/deploy approve (?<id>[A-Za-z0-9._-]+:[A-Za-z0-9-]+)(?: (?<minutes>[1-9][0-9]{0,2}))?$/;
const INSPECT_RE = /^\/deploy inspect (?<check>dlq|tables|alarms|errors|dlq-history|cost|logs)$/;
export const INSPECT_CHECKS = ['dlq', 'tables', 'alarms', 'errors', 'dlq-history', 'cost', 'logs'] as const;
export const APPROVAL_DEFAULT_MINUTES = 60;
export const APPROVAL_MAX_MINUTES = 240;
const USAGE = [
  'Usage (first line of the comment):',
  '`/deploy diff <stacks> [ref] [--allow-iam-changes] [--allow-ddb-changes]`',
  '`/deploy run <stacks> <diff-build-id>`',
  '`/deploy approve <diff-build-id> [minutes]` (owner only: lets the agent trigger run that one diff build)',
  `\`/deploy inspect <${INSPECT_CHECKS.join('|')}>\` (read-only counts, no deploy)`,
  `Stacks: ${ALLOWED_STACKS.join(', ')}, or ${Object.keys(PRESETS).join(', ')}.`,
].join('\n');

export class CommandError extends Error {}

export function normalizeStacks(raw: string): string[] {
  if (!/^[a-z0-9,-]+$/.test(raw)) throw new CommandError(`Stacks may only contain a-z, 0-9, '-' and ','.`);
  const out: string[] = [];
  for (const token of raw.split(',').filter(Boolean)) {
    for (const stack of PRESETS[token] ?? [token]) {
      if (!ALLOWED_STACKS.includes(stack)) {
        throw new CommandError(`\`${stack}\` is not in the runner allowlist (${ALLOWED_STACKS.join(', ')}).`);
      }
      if (!out.includes(stack)) out.push(stack);
    }
  }
  if (out.length === 0) throw new CommandError('No stacks given.');
  return out;
}

export type Command =
  | { kind: 'diff'; stacks: string; ref: string; allowIam: boolean; allowDdb: boolean }
  | { kind: 'run'; stacks: string; diffBuildId: string }
  | { kind: 'approve'; diffBuildId: string; minutes: number }
  | { kind: 'inspect'; check: (typeof INSPECT_CHECKS)[number] };

/** null when the comment is not a /deploy command at all. */
export function parseCommand(commentBody: string): Command | null {
  const first = (commentBody.split(/\r?\n/)[0] ?? '').trim();
  if (first !== '/deploy' && !first.startsWith('/deploy ')) return null;
  const diff = DIFF_RE.exec(first);
  if (diff?.groups) {
    normalizeStacks(diff.groups.stacks);
    const flags = diff.groups.flags ?? '';
    return {
      kind: 'diff',
      stacks: diff.groups.stacks,
      ref: diff.groups.ref ?? 'main',
      allowIam: flags.includes('--allow-iam-changes'),
      allowDdb: flags.includes('--allow-ddb-changes'),
    };
  }
  const run = RUN_RE.exec(first);
  if (run?.groups) {
    normalizeStacks(run.groups.stacks);
    return { kind: 'run', stacks: run.groups.stacks, diffBuildId: run.groups.id };
  }
  const approve = APPROVE_RE.exec(first);
  if (approve?.groups) {
    const minutes = Number(approve.groups.minutes ?? APPROVAL_DEFAULT_MINUTES);
    if (minutes > APPROVAL_MAX_MINUTES) throw new CommandError(`An approval lasts at most ${APPROVAL_MAX_MINUTES} minutes.`);
    return { kind: 'approve', diffBuildId: approve.groups.id, minutes };
  }
  const inspect = INSPECT_RE.exec(first);
  if (inspect?.groups) return { kind: 'inspect', check: inspect.groups.check as (typeof INSPECT_CHECKS)[number] };
  throw new CommandError(`Not a valid /deploy command.\n\n${USAGE}`);
}

export function signatureValid(secret: string, body: string, header: string | undefined): boolean {
  if (!header || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`, 'utf8');
  const given = Buffer.from(header, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const respond = (statusCode: number, body: string): HttpResponse => ({ statusCode, body });

interface CommentPayload {
  action?: string;
  repository?: { full_name?: string };
  sender?: { login?: string };
  issue?: { number?: number };
  comment?: { id?: number; body?: string; created_at?: string; author_association?: string; user?: { login?: string } };
}

export async function handleRequest(req: HttpRequest, cfg: Config, deps: Deps): Promise<HttpResponse> {
  if (req.method !== 'POST') return respond(405, 'method not allowed');

  const secret = await deps.getParameter(cfg.secretParam);
  if (!signatureValid(secret, req.body, req.headers['x-hub-signature-256'])) {
    deps.log('rejected: bad signature');
    return respond(401, 'unauthorized');
  }

  const event = req.headers['x-github-event'];
  if (event === 'ping') return respond(200, 'pong');
  if (event !== 'issue_comment' && event !== 'pull_request') return respond(204, '');

  const delivery = req.headers['x-github-delivery'] ?? '';
  if (!/^[0-9A-Fa-f-]{8,64}$/.test(delivery)) return respond(400, 'bad delivery id');
  if (event === 'pull_request') return handlePullRequest(req.body, delivery, cfg, deps);

  let payload: CommentPayload;
  try {
    payload = JSON.parse(req.body) as CommentPayload;
  } catch {
    return respond(400, 'bad payload');
  }
  if (payload.action !== 'created') return respond(204, '');

  const comment = payload.comment ?? {};
  if (
    payload.repository?.full_name !== cfg.repository ||
    comment.user?.login !== cfg.allowedLogin ||
    payload.sender?.login !== cfg.allowedLogin ||
    comment.author_association !== 'OWNER'
  ) {
    deps.log(`rejected: sender or repository not allowed (delivery ${delivery})`);
    return respond(403, 'forbidden');
  }
  const issue = payload.issue?.number;
  if (issue !== cfg.controlIssue) return respond(204, '');

  const createdAt = Date.parse(comment.created_at ?? '');
  const ageMs = deps.now() - createdAt;
  if (!Number.isFinite(createdAt) || ageMs > cfg.maxCommentAgeSeconds * 1000 || ageMs < -60_000) {
    deps.log(`rejected: comment outside the ${cfg.maxCommentAgeSeconds}s window (delivery ${delivery})`);
    return respond(409, 'stale');
  }

  const reply = async (text: string): Promise<void> => {
    try {
      await deps.postComment(issue, text, await deps.getParameter(cfg.tokenParam));
    } catch (err) {
      deps.log(`reply failed: ${(err as Error).name}`);
    }
  };

  let command: Command | null;
  try {
    command = parseCommand(comment.body ?? '');
  } catch (err) {
    if (err instanceof CommandError) {
      await reply(`Not started. ${err.message}`);
      return respond(400, 'bad command');
    }
    throw err;
  }
  if (!command) return respond(204, '');

  return executeCommand(command, { delivery, commentId: String(comment.id ?? ''), reply }, cfg, deps);
}

interface ExecContext {
  delivery: string;
  /** '' when the command did not come from a GitHub comment. */
  commentId: string;
  reply: (text: string) => Promise<void>;
  /** Extra build env for a run started under an owner approval (audit trail). */
  runEnv?: Record<string, string>;
}

/** The shared diff/run logic; the caller has already authenticated the sender. */
async function executeCommand(command: Command, ctx: ExecContext, cfg: Config, deps: Deps): Promise<HttpResponse> {
  const { delivery, commentId, reply } = ctx;
  const recent = await deps.getBuilds(await deps.recentBuildIds(20));
  if (recent.some((b) => b.env.TRIGGER_DELIVERY_ID === delivery)) {
    deps.log(`ignored: delivery ${delivery} already started a build`);
    return respond(200, 'duplicate');
  }

  const trigger = { TRIGGER_DELIVERY_ID: delivery, TRIGGER_COMMENT_ID: commentId };

  if (command.kind === 'approve') {
    const expiresAtMs = deps.now() + command.minutes * 60_000;
    await deps.putRecord(approvalName(cfg, command.diffBuildId), JSON.stringify({ exp: expiresAtMs, used: false }));
    await reply(
      `Approval recorded for \`${command.diffBuildId}\` for ${command.minutes} minutes. The agent trigger may now start \`run\` for that one diff build, ` +
        'and only if every runner gate passed and the diff changes Lambda function code only. IAM, table or other stack changes still need your own `/deploy run`.',
    );
    return respond(200, 'approval recorded');
  }

  if (command.kind === 'inspect') {
    const twin = inspectTwin(recent, command.check, deps.now());
    if (twin) {
      await reply(
        `Not started: inspect build #${twin.number ?? '?'} \`${twin.id}\` for \`${command.check}\` `
          + (twin.status === 'IN_PROGRESS' ? 'is still running' : 'succeeded less than 10 minutes ago')
          + '; its result is on this issue.',
      );
      return respond(200, 'duplicate inspect');
    }
    const build = await deps.startBuild({
      sourceVersion: 'main',
      computeType: INSPECT_COMPUTE_TYPE,
      env: {
        PROFILE: cfg.profile,
        STACKS: 'all-basic-ordered',
        MODE: 'inspect',
        GIT_REF: 'main',
        INSPECT_CHECK: command.check,
        ALLOW_IAM_CHANGES: 'false',
        ALLOW_DDB_CHANGES: 'false',
        ...trigger,
      },
    });
    deps.log(`started inspect build ${build.id} (${command.check}) for delivery ${delivery}`);
    await reply(`Started **inspect** build #${build.number ?? '?'} \`${build.id}\` · check \`${command.check}\` (read-only). The result is posted here when it ends.`);
    return respond(202, 'started');
  }

  if (command.kind === 'diff') {
    const twin = diffTwin(recent, command);
    if (twin) {
      await reply(
        [
          `Not started: diff build #${twin.number ?? '?'} \`${twin.id}\` already covers \`${command.stacks}\` at \`${command.ref}\` `
            + `(${isQueued(twin) ? 'queued' : (twin.status ?? 'unknown').toLowerCase()}).`,
          '',
          'When it succeeds and you have reviewed the diff, deploy exactly that commit with:',
          `\`/deploy run ${command.stacks} ${twin.id}\``,
        ].join('\n'),
      );
      return respond(200, 'duplicate diff');
    }
    const build = await deps.startBuild({
      sourceVersion: command.ref,
      env: {
        PROFILE: cfg.profile,
        STACKS: command.stacks,
        MODE: 'diff',
        GIT_REF: command.ref,
        ALLOW_IAM_CHANGES: String(command.allowIam),
        ALLOW_DDB_CHANGES: String(command.allowDdb),
        ...trigger,
      },
    });
    deps.log(`started diff build ${build.id} for delivery ${delivery}`);
    await reply(
      [
        `Started **diff** build #${build.number ?? '?'} \`${build.id}\` · stacks \`${command.stacks}\` · ref \`${command.ref}\`` +
          (command.allowIam || command.allowDdb
            ? ` · allow ${[command.allowIam && 'IAM', command.allowDdb && 'DynamoDB'].filter(Boolean).join(' + ')} changes`
            : ''),
        '',
        'When it succeeds and you have reviewed the diff, deploy exactly that commit with:',
        `\`/deploy run ${command.stacks} ${build.id}\``,
      ].join('\n'),
    );
    return respond(202, 'started');
  }

  const [diffBuild] = await deps.getBuilds([command.diffBuildId]);
  const problem = !diffBuild
    ? 'that diff build was not found'
    : diffBuild.projectName !== cfg.projectName
      ? 'that build belongs to another project'
      : diffBuild.status !== 'SUCCEEDED'
        ? `that diff build is ${diffBuild.status ?? 'unknown'}, not SUCCEEDED`
        : diffBuild.env.MODE !== 'diff'
          ? 'that build is not a diff build'
          : diffBuild.env.PROFILE !== cfg.profile
            ? 'that diff build was for another profile'
            : !/^[0-9a-f]{40}$/.test(diffBuild.resolvedSourceVersion ?? '')
              ? 'that diff build has no resolved commit'
              : normalizeStacks(diffBuild.env.STACKS ?? '').join(',') !== normalizeStacks(command.stacks).join(',')
                ? `that diff build covered \`${diffBuild.env.STACKS ?? ''}\`, not \`${command.stacks}\``
                : null;
  if (problem || !diffBuild) {
    await reply(`Not started: ${problem}.`);
    return respond(409, 'diff build mismatch');
  }

  const sha = diffBuild.resolvedSourceVersion as string;
  const build = await deps.startBuild({
    sourceVersion: sha,
    env: {
      PROFILE: cfg.profile,
      STACKS: diffBuild.env.STACKS ?? command.stacks,
      MODE: 'deploy',
      GIT_REF: diffBuild.env.GIT_REF ?? sha,
      DIFF_BUILD_ID: diffBuild.id,
      ALLOW_IAM_CHANGES: diffBuild.env.ALLOW_IAM_CHANGES === 'true' ? 'true' : 'false',
      ALLOW_DDB_CHANGES: diffBuild.env.ALLOW_DDB_CHANGES === 'true' ? 'true' : 'false',
      ...(ctx.runEnv ?? {}),
      ...trigger,
    },
  });
  deps.log(`started deploy build ${build.id} from ${diffBuild.id} for delivery ${delivery}`);
  await reply(
    `Started **deploy** build #${build.number ?? '?'} \`${build.id}\` · from diff build \`${diffBuild.id}\` · ` +
      `commit \`${sha.slice(0, 12)}\` · stacks \`${diffBuild.env.STACKS ?? command.stacks}\``,
  );
  return respond(202, 'started');
}

export const approvalName = (cfg: Config, diffBuildId: string): string =>
  `/edforge/${cfg.profile}/runner/approvals/${diffBuildId.replace(/[^A-Za-z0-9._-]/g, '_')}`;

interface ApprovalRecord {
  exp: number;
  used: boolean;
}

/**
 * The record the signed `issue_comment.created` webhook wrote for this diff build
 * (owner sender, owner association, fresh comment; edits never reach it). Agents hold
 * no ssm permission and cannot forge the HMAC, so nothing re-reads comments here.
 */
export async function readApproval(diffBuildId: string, cfg: Config, deps: Deps): Promise<ApprovalRecord | null> {
  const raw = await deps.getSwitch(approvalName(cfg, diffBuildId));
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as Partial<ApprovalRecord>;
    return typeof rec.exp === 'number' && typeof rec.used === 'boolean' ? { exp: rec.exp, used: rec.used } : null;
  } catch {
    return null;
  }
}

/**
 * An agent `run` starts only inside the owner's signed, time-boxed
 * `/deploy approve <diff build id>` (DR-059), once, and only for a diff that
 * passes the same gates as auto-deploy (autoDeployBlocker: gates passed, Lambda
 * function code only, no allow flags, main unmoved, last deploy GREEN, every
 * commit reviewed). Anything else stays the owner's `/deploy run`.
 */
async function agentRun(
  command: Extract<Command, { kind: 'run' }>,
  who: string,
  post: (text: string) => Promise<void>,
  cfg: Config,
  deps: Deps,
): Promise<HttpResponse> {
  const refuse = async (reason: string): Promise<HttpResponse> => {
    await post(`Not started. Agent trigger by ${who} asked for \`run\`: ${reason}.`);
    return respond(403, 'run refused');
  };
  const token = await deps.getParameter(cfg.tokenParam);
  const approval = await readApproval(command.diffBuildId, cfg, deps);
  if (!approval || approval.exp <= deps.now()) {
    return refuse(`no unexpired owner approval; the owner posts \`/deploy approve ${command.diffBuildId}\` first`);
  }
  if (approval.used) return refuse('an approval covers one run and this one was already used');

  const [diffBuild] = await deps.getBuilds([command.diffBuildId]);
  if (!diffBuild || diffBuild.projectName !== cfg.projectName || diffBuild.env.MODE !== 'diff' || diffBuild.env.PROFILE !== cfg.profile) {
    return refuse('that is not a diff build of this project and profile');
  }
  const used = (await deps.getBuilds(await deps.recentBuildIds(20))).some((b) => b.env.MODE === 'deploy' && b.env.DIFF_BUILD_ID === diffBuild.id);
  if (used) return refuse('an approval covers one run and this diff build was already deployed');
  const blocker = await autoDeployBlocker(diffBuild, diffBuild.status ?? '', cfg, deps, token);
  if (blocker) return refuse(`${blocker}. This needs the owner's own \`/deploy run\``);

  await deps.putRecord(approvalName(cfg, diffBuild.id), JSON.stringify({ exp: approval.exp, used: true }));
  await post(`Agent trigger by ${who} · \`run\` inside the owner's approval · diff build \`${diffBuild.id}\``);
  return executeCommand(
    command,
    {
      delivery: `agent-${randomUUID()}`,
      commentId: '',
      reply: post,
      runEnv: { AGENT_RUN: 'true', APPROVAL_EXPIRES_AT: new Date(approval.exp).toISOString() },
    },
    cfg,
    deps,
  );
}

export const AGENT_TRIGGER_KEY = 'agentTrigger';

export interface AgentTriggerEvent {
  agentTrigger: { command?: string; requester?: string };
}

export function isAgentTriggerEvent(event: unknown): event is AgentTriggerEvent {
  return typeof event === 'object' && event !== null && AGENT_TRIGGER_KEY in event;
}

const clean = (v: string): string => v.replace(/[`\r\n]+/g, ' ').trim();

/**
 * Agent path: IAM (lambda:InvokeFunction on this function, held only by the
 * trigger user) replaces the GitHub signature. A diff or inspect deploys nothing, so
 * no approval is needed; a run needs the owner's approval comment (agentRun).
 */
export async function handleAgentTrigger(event: AgentTriggerEvent, cfg: Config, deps: Deps): Promise<HttpResponse> {
  const { command: raw = '', requester = '' } = event.agentTrigger ?? {};
  const post = async (text: string): Promise<void> => {
    try {
      await deps.postComment(cfg.controlIssue, text, await deps.getParameter(cfg.tokenParam));
    } catch (err) {
      deps.log(`reply failed: ${(err as Error).name}`);
    }
  };

  const who = clean(requester);
  if (!/^[A-Za-z0-9 ._:-]{1,80}$/.test(who)) return respond(400, 'requester must be 1-80 chars of A-Za-z0-9 ._:-');

  let command: Command | null;
  try {
    command = parseCommand(raw);
  } catch (err) {
    if (err instanceof CommandError) return respond(400, err.message);
    throw err;
  }
  if (!command) return respond(400, 'not a /deploy command');
  if (command.kind === 'approve') {
    await post(`Not started. Agent trigger by ${who} asked for \`approve\`; only the owner can approve.`);
    return respond(403, 'owner only');
  }
  if (command.kind === 'inspect') {
    await post(`Agent trigger by ${who} · \`inspect ${command.check}\``);
    return executeCommand(command, { delivery: `agent-${randomUUID()}`, commentId: '', reply: post }, cfg, deps);
  }
  if (command.kind === 'run') return agentRun(command, who, post, cfg, deps);
  if (command.allowIam || command.allowDdb) {
    await post(`Not started. Agent trigger by ${who} asked for an IAM or DynamoDB allow flag; the owner must post that diff command.`);
    return respond(403, 'allow flags are owner-only');
  }
  if (command.ref !== 'main') {
    await post(`Not started. Agent trigger by ${who} asked for ref \`${command.ref}\`; only \`main\` is allowed.`);
    return respond(403, 'only main');
  }

  await post(`Agent trigger by ${who} · \`diff\` · stacks \`${command.stacks}\``);
  return executeCommand(command, { delivery: `agent-${randomUUID()}`, commentId: '', reply: post }, cfg, deps);
}

export function configFromEnv(env: Record<string, string | undefined>): Config {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`missing env ${k}`);
    return v;
  };
  return {
    projectName: need('PROJECT_NAME'),
    profile: need('RUNNER_PROFILE'),
    repository: need('REPOSITORY'),
    allowedLogin: need('ALLOWED_LOGIN'),
    controlIssue: Number(need('CONTROL_ISSUE')),
    secretParam: need('SECRET_PARAM'),
    tokenParam: need('TOKEN_PARAM'),
    switchParam: need('SWITCH_PARAM'),
    maxCommentAgeSeconds: Number(env.MAX_COMMENT_AGE_SECONDS ?? '300'),
  };
}
