/**
 * CodeBuild Build State Change → sanitized completion comment on the GitHub
 * control issue. Pure logic; AWS and GitHub calls come in through `Deps`.
 *
 * Only comments on terminal runner builds (`SUCCEEDED`, `FAILED`, `STOPPED`)
 * belonging to the configured project, profile, mode (`diff` | `deploy` | `retest`), and
 * allowlisted stacks. Manual/ad-hoc Console builds (missing PROFILE) and
 * non-runner builds are ignored cleanly without posting.
 *
 * Then runs the auto-deploy chain (auto.ts) and appends its note. Deploy and
 * retest results, and auto-chain notes, also go to the merged PR (TRIGGER_PR).
 *
 * Output is strictly structured and sanitized (DR-021): never emits account
 * IDs, ARNs, emails, or raw build logs.
 */
import { chainAfterBuild } from './auto';
import { ALLOWED_STACKS, type BuildInfo, type Config, type Deps, normalizeStacks } from './core';

export type TerminalBuildStatus = 'SUCCEEDED' | 'FAILED' | 'STOPPED';

const TERMINAL_STATUSES = new Set<string>(['SUCCEEDED', 'FAILED', 'STOPPED']);
const FAILED_PHASE_STATUSES = new Set<string>(['FAILED', 'FAULT', 'TIMED_OUT', 'STOPPED']);

const BUILD_ARN_RE = /^arn:aws(?:-[a-z0-9-]+)?:codebuild:[a-z0-9-]+:\d{12}:build\/([A-Za-z0-9._-]+:[A-Za-z0-9-]+)$/;
const SHORT_BUILD_ID_RE = /^([A-Za-z0-9._-]+:[A-Za-z0-9-]+)$/;
const DIFF_ENTRY_RE = /^([a-z0-9-]+):(?:\+(\d+)~(\d+)-(\d+)|(n\/a)):(pass|fail|pending)$/;
const SAFE_PHASE_RE = /^[A-Z0-9_]{1,32}$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,64}$/;
const SAFE_RAW_STACKS_RE = /^[a-z0-9,-]{1,128}$/;
const DEPLOY_RECEIPT_RE = /^health=(ok|unhealthy|n\/a);smoke=(\d{1,4}\/\d{1,4}|missing|n\/a);verdict=(GREEN|RED)$/;
const RETEST_RECEIPT_RE = /^smoke=(\d{1,4}\/\d{1,4}|missing|n\/a);roles=(\d{1,4}\/\d{1,4}|missing|n\/a);verdict=(GREEN|RED)$/;
const PR_RE = /^[1-9]\d{0,6}$/;
export type RunnerMode = 'diff' | 'deploy' | 'retest' | 'publish' | 'inspect';

export interface CodeBuildStateChangeEvent {
  source?: string;
  'detail-type'?: string;
  detail?: {
    'build-status'?: string;
    'project-name'?: string;
    'build-id'?: string;
  };
}

export interface DiffSummaryEntry {
  stack: string;
  counts: string;
  gate: 'pass' | 'fail' | 'pending';
}

export interface DeployReceipt {
  health: 'ok' | 'unhealthy' | 'n/a';
  smoke: string;
  verdict: 'GREEN' | 'RED';
}

export interface CompletionResult {
  commented: boolean;
  reason?: string;
  buildId?: string;
}

export function isCodeBuildStateChangeEvent(event: unknown): event is CodeBuildStateChangeEvent {
  if (!event || typeof event !== 'object') return false;
  const e = event as Record<string, unknown>;
  // HTTP Function URL events always carry requestContext.http and must never enter this path.
  const rc = e.requestContext as Record<string, unknown> | undefined;
  if (rc && typeof rc === 'object' && 'http' in rc) return false;
  return e.source === 'aws.codebuild' && e['detail-type'] === 'CodeBuild Build State Change';
}

/**
 * Extracts `<project>:<uuid>` from an EventBridge CodeBuild build ARN or a
 * short build id, and verifies it belongs to `expectedProject`. Returns null
 * on mismatch or malformed input so the raw ARN is never echoed or queried.
 */
export function extractBuildId(rawId: string | undefined, expectedProject: string): string | null {
  if (!rawId) return null;
  const match = BUILD_ARN_RE.exec(rawId) ?? SHORT_BUILD_ID_RE.exec(rawId);
  if (!match) return null;
  const buildId = match[1];
  const sep = buildId.indexOf(':');
  if (sep <= 0 || buildId.slice(0, sep) !== expectedProject) return null;
  return buildId;
}

export function formatDuration(build: Pick<BuildInfo, 'startTimeMs' | 'endTimeMs' | 'phases'>): string {
  let totalSeconds: number | undefined;
  if (
    typeof build.startTimeMs === 'number' &&
    typeof build.endTimeMs === 'number' &&
    Number.isFinite(build.startTimeMs) &&
    Number.isFinite(build.endTimeMs) &&
    build.endTimeMs >= build.startTimeMs
  ) {
    totalSeconds = Math.round((build.endTimeMs - build.startTimeMs) / 1000);
  } else if (Array.isArray(build.phases) && build.phases.length > 0) {
    const sum = build.phases.reduce(
      (acc, p) =>
        typeof p.durationInSeconds === 'number' && Number.isFinite(p.durationInSeconds) && p.durationInSeconds >= 0
          ? acc + p.durationInSeconds
          : acc,
      0,
    );
    if (build.phases.some((p) => typeof p.durationInSeconds === 'number' && Number.isFinite(p.durationInSeconds))) {
      totalSeconds = Math.round(sum);
    }
  }
  if (totalSeconds === undefined) return 'n/a';
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/**
 * Parses CodeBuild's exported `DIFF_SUMMARY` ("stack:+A~M-D:pass;...") against
 * the strict stack allowlist. Any malformed or unallowlisted token is dropped.
 */
export function parseDiffSummary(raw: string | undefined): DiffSummaryEntry[] {
  if (!raw) return [];
  const entries: DiffSummaryEntry[] = [];
  for (const token of raw.split(';')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const match = DIFF_ENTRY_RE.exec(trimmed);
    if (!match) continue;
    const [, stack, add, mod, del, na, gate] = match;
    if (!ALLOWED_STACKS.includes(stack)) continue;
    entries.push({
      stack,
      counts: na ? 'n/a' : `+${add} ~${mod} -${del}`,
      gate: gate as DiffSummaryEntry['gate'],
    });
  }
  return entries;
}

/**
 * Parses CodeBuild's exported `DEPLOY_RECEIPT`
 * ("health=ok;smoke=7/7;verdict=GREEN"). Anything else is dropped.
 */
export function parseDeployReceipt(raw: string | undefined): DeployReceipt | null {
  const match = DEPLOY_RECEIPT_RE.exec((raw ?? '').trim());
  if (!match) return null;
  return { health: match[1] as DeployReceipt['health'], smoke: match[2], verdict: match[3] as DeployReceipt['verdict'] };
}

export interface RetestReceipt {
  smoke: string;
  roles: string;
  verdict: 'GREEN' | 'RED';
}

/** Parses the exported `RETEST_RECEIPT` ("smoke=7/7;roles=103/103;verdict=GREEN"). */
export function parseRetestReceipt(raw: string | undefined): RetestReceipt | null {
  const match = RETEST_RECEIPT_RE.exec((raw ?? '').trim());
  if (!match) return null;
  return { smoke: match[1], roles: match[2], verdict: match[3] as RetestReceipt['verdict'] };
}

const INSPECT_LINE_RE = /^[A-Za-z0-9 /_.=:,()-]{1,110}$/;
const MAX_INSPECT_LINES = 40;

/** Parses the exported `INSPECT_RESULT` ("line|line|..."): counts and names only. */
export function parseInspectResult(raw: string | undefined): string[] {
  return (raw ?? '')
    .split('|')
    .map((line) => line.trim())
    .filter((line) => INSPECT_LINE_RE.test(line))
    .slice(0, MAX_INSPECT_LINES);
}

const RETEST_FAILURE_RE = /^[A-Za-z0-9 /_{}.<=>()'-]{1,110}$/;
const MAX_RETEST_FAILURES = 30;

/** Parses the exported `RETEST_FAILURES` ("role GET /route 403 (want allow)|..."). */
export function parseRetestFailures(raw: string | undefined): string[] {
  return (raw ?? '')
    .split('|')
    .map((line) => line.trim())
    .filter((line) => RETEST_FAILURE_RE.test(line) && !/<[a-z-]+>/.test(line))
    .slice(0, MAX_RETEST_FAILURES);
}

/** Belt-and-suspenders DR-021 guard: strips ARNs, 12-digit account IDs, and emails. */
export function sanitizeComment(text: string): string {
  return text
    .replace(/arn:aws(?:-[a-z0-9-]+)?:[^\s`"')]+/gi, '[redacted-arn]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\b\d{12}\b/g, '[redacted-account]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.?[A-Za-z0-9_-]*/g, '[redacted-jwt]')
    .replace(/(?<!edforge-deploy-runner:)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[redacted-uuid]')
    .replace(/\b[a-z0-9.-]+\.(?:amazonaws\.com|amazoncognito\.com|cloudfront\.net)\b/gi, '[redacted-host]')
    .replace(/\b(?!www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.edforge\.app\b/gi, '[redacted-host]')
    .replace(/\b[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]{6,}\b/g, '[redacted-pool-id]');
}

function failedPhaseName(build: BuildInfo): string | undefined {
  for (const phase of build.phases ?? []) {
    if (
      phase.phaseStatus &&
      FAILED_PHASE_STATUSES.has(phase.phaseStatus) &&
      phase.phaseType &&
      SAFE_PHASE_RE.test(phase.phaseType)
    ) {
      return phase.phaseType;
    }
  }
  return undefined;
}

function shortCommit(build: BuildInfo): string {
  if (/^[0-9a-f]{40}$/i.test(build.resolvedSourceVersion ?? '')) {
    return (build.resolvedSourceVersion as string).slice(0, 12).toLowerCase();
  }
  const ref = build.env.GIT_REF ?? '';
  if (SAFE_REF_RE.test(ref)) return ref;
  return 'unknown';
}

export function formatCompletionComment(
  build: BuildInfo,
  buildId: string,
  status: TerminalBuildStatus,
  mode: RunnerMode,
  normalizedStacks: string[],
): string {
  const num = build.number !== undefined ? `#${build.number}` : '#?';
  const duration = formatDuration(build);
  const phase = status === 'SUCCEEDED' ? undefined : failedPhaseName(build);
  const statusPart = phase ? `**${status}** (phase: \`${phase}\`)` : `**${status}**`;

  const metaParts = [
    `Commit: \`${shortCommit(build)}\``,
    `Stacks: \`${normalizedStacks.join(', ')}\``,
  ];
  const diffBuildId = build.env.DIFF_BUILD_ID ?? '';
  if (mode === 'deploy' && SHORT_BUILD_ID_RE.test(diffBuildId)) {
    metaParts.push(`Diff build: \`${diffBuildId}\``);
  }
  const retestOf = build.env.RETEST_OF ?? '';
  if (mode === 'retest' && SHORT_BUILD_ID_RE.test(retestOf)) {
    metaParts.push(`Retest of: \`${retestOf}\``);
  }

  const lines = [
    `**${mode}** build ${num} \`${buildId}\` · ${statusPart} · duration \`${duration}\``,
    metaParts.join(' · '),
  ];

  if (mode === 'deploy') {
    const receipt = parseDeployReceipt(build.exportedEnv?.DEPLOY_RECEIPT);
    // A build that did not succeed is RED whatever its receipt says.
    const verdict = status === 'SUCCEEDED' && receipt ? receipt.verdict : 'RED';
    lines.push(
      '',
      `Health: \`${receipt?.health ?? 'n/a'}\` · Smoke: \`${receipt?.smoke ?? 'n/a'}\` · Verdict: **${verdict}**`,
    );
  }

  if (mode === 'retest') {
    const receipt = parseRetestReceipt(build.exportedEnv?.RETEST_RECEIPT);
    const verdict = status === 'SUCCEEDED' && receipt ? receipt.verdict : 'RED';
    lines.push('', `Smoke: \`${receipt?.smoke ?? 'n/a'}\` · Roles: \`${receipt?.roles ?? 'n/a'}\` · Verdict: **${verdict}**`);
    const failures = parseRetestFailures(build.exportedEnv?.RETEST_FAILURES);
    if (failures.length > 0) {
      lines.push('', 'Failed checks (role, route, status):', '```', ...failures, '```');
    }
  }

  if (mode === 'inspect') {
    const check = /^(dlq|tables|alarms|errors|dlq-history|cost|logs)$/.test(build.env.INSPECT_CHECK ?? '') ? build.env.INSPECT_CHECK : 'unknown';
    const result = parseInspectResult(build.exportedEnv?.INSPECT_RESULT);
    lines.push('', `Check: \`${check}\` (read-only, no item data)`);
    lines.push(...(status === 'SUCCEEDED' && result.length > 0 ? ['```', ...result, '```'] : ['No result: the inspect build did not finish.']));
  }

  if (mode === 'publish') {
    const reason = /^[A-Za-z0-9 :_.@/-]{1,120}$/.test(build.exportedEnv?.PUBLISH_FAILURE ?? '') ? build.exportedEnv?.PUBLISH_FAILURE : undefined;
    if (status !== 'SUCCEEDED' && reason) lines.push('', `Reason: \`${reason}\``);
    lines.push(
      '',
      status === 'SUCCEEDED'
        ? 'Each changed package is on npm or staged for approval. To publish staged versions, the owner runs `bash scripts/deploy/approve-staged.sh` on the Mac (lists every staged version, asks for the 2FA code once).'
        : 'A package was **not** published (`@aibrains/shared-types` or `@aibrains/pdf-renderer`), so nothing may pin that version. The owner decides the retry.',
    );
  }

  if (mode === 'diff' && status === 'SUCCEEDED') {
    const diffEntries = parseDiffSummary(build.exportedEnv?.DIFF_SUMMARY);
    if (diffEntries.length > 0) {
      lines.push('', 'Stack diff summary:');
      for (const entry of diffEntries) {
        lines.push(`- \`${entry.stack}\`: \`${entry.counts}\` (gates: ${entry.gate})`);
      }
    }
    const rawStacks = build.env.STACKS ?? '';
    const stacksArg = SAFE_RAW_STACKS_RE.test(rawStacks) ? rawStacks : normalizedStacks.join(',');
    lines.push('', 'Deploy this exact commit after review:', `\`/deploy run ${stacksArg} ${buildId}\``);
  }

  return sanitizeComment(lines.join('\n'));
}

const LOG_TAIL_LINES = 25;
const LOG_LINE_MAX = 160;
const SAFE_LOG_LINE_RE = /^[A-Za-z0-9 /_.=:,()\-[\]#>]+$/;

/**
 * Last lines of a failed build log for the comment. Only lines made of plain
 * route-safe characters survive, long tokens and secret-looking values are
 * dropped, and sanitizeComment still runs over the whole comment (DR-021).
 */
export function formatLogTail(rawLines: string[]): string[] {
  const kept: string[] = [];
  for (const raw of rawLines) {
    // eslint-disable-next-line no-control-regex -- strips ANSI colour codes from build log lines
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '').slice(0, LOG_LINE_MAX);
    if (!line.trim() || !SAFE_LOG_LINE_RE.test(line)) continue;
    if (/[A-Za-z0-9+/_=-]{32,}/.test(line)) continue;
    if (/(secret|token|password|passwd|authorization|bearer|api[_-]?key|access[_-]?key)/i.test(line)) continue;
    kept.push(line);
  }
  return kept.slice(-LOG_TAIL_LINES);
}

export async function handleBuildStateChange(
  event: CodeBuildStateChangeEvent,
  cfg: Config,
  deps: Deps,
): Promise<CompletionResult> {
  const detail = event.detail ?? {};
  const eventStatus = detail['build-status'] ?? '';
  if (!TERMINAL_STATUSES.has(eventStatus)) {
    deps.log(`ignored completion event: non-terminal status`);
    return { commented: false, reason: 'non_terminal_status' };
  }

  if (detail['project-name'] !== cfg.projectName) {
    deps.log(`ignored completion event: project mismatch`);
    return { commented: false, reason: 'wrong_project' };
  }

  const buildId = extractBuildId(detail['build-id'], cfg.projectName);
  if (!buildId) {
    deps.log(`ignored completion event: invalid build id`);
    return { commented: false, reason: 'invalid_build_id' };
  }

  const [build] = await deps.getBuilds([buildId]);
  if (!build) {
    deps.log(`ignored completion event: build ${buildId} not found`);
    return { commented: false, reason: 'build_not_found', buildId };
  }

  if (build.projectName !== cfg.projectName) {
    deps.log(`ignored completion event: build ${buildId} belongs to another project`);
    return { commented: false, reason: 'wrong_project', buildId };
  }

  if (build.env.PROFILE !== cfg.profile) {
    deps.log(`ignored completion event: build ${buildId} is manual or for another profile`);
    return { commented: false, reason: 'wrong_or_missing_profile', buildId };
  }

  const mode = build.env.MODE;
  if (mode !== 'diff' && mode !== 'deploy' && mode !== 'retest' && mode !== 'publish' && mode !== 'inspect') {
    deps.log(`ignored completion event: build ${buildId} has non-runner mode`);
    return { commented: false, reason: 'invalid_mode', buildId };
  }

  let normalizedStacks: string[];
  try {
    normalizedStacks = normalizeStacks(build.env.STACKS ?? '');
  } catch {
    deps.log(`ignored completion event: build ${buildId} has non-allowlisted stacks`);
    return { commented: false, reason: 'invalid_stacks', buildId };
  }

  const status = (
    build.status && TERMINAL_STATUSES.has(build.status) ? build.status : eventStatus
  ) as TerminalBuildStatus;

  const token = await deps.getParameter(cfg.tokenParam);
  let note: string | undefined;
  try {
    note = await chainAfterBuild(build, buildId, status, mode, cfg, deps, token);
  } catch (err) {
    deps.log(`auto chain error: ${(err as Error).name}`);
    note = 'The automatic next step failed, so nothing more was started. The owner decides the next step.';
  }
  let logTail: string[] = [];
  if (status !== 'SUCCEEDED' && deps.getLogTail) {
    try {
      logTail = formatLogTail(await deps.getLogTail(build, 60));
    } catch (err) {
      deps.log(`log tail failed: ${(err as Error).name}`);
    }
  }
  const comment = sanitizeComment(
    [
      formatCompletionComment(build, buildId, status, mode, normalizedStacks),
      ...(logTail.length ? ['', 'Last log lines (redacted, safe characters only):', '```', ...logTail, '```'] : []),
      ...(note ? ['', note] : []),
    ].join('\n'),
  );
  await deps.postComment(cfg.controlIssue, comment, token);
  deps.log(`posted completion comment for ${buildId} (${mode} ${status})`);

  const pr = build.env.TRIGGER_PR ?? '';
  if (PR_RE.test(pr) && pr !== String(cfg.controlIssue) && (mode !== 'diff' || note)) {
    try {
      await deps.postComment(Number(pr), comment, token);
    } catch (err) {
      deps.log(`PR comment failed: ${(err as Error).name}`);
    }
  }
  return { commented: true, buildId };
}
