import {
  type CodeBuildStateChangeEvent,
  extractBuildId,
  formatDuration,
  handleBuildStateChange,
  isCodeBuildStateChangeEvent,
  parseDeployReceipt,
  parseDiffSummary,
  sanitizeComment,
} from './completion';
import type { BuildInfo, Config, Deps } from './core';

const SHA = 'b'.repeat(40);
const START_MS = Date.parse('2026-12-02T06:00:00Z');
const SAMPLE_ACCOUNT = '000000000000';
const SAMPLE_BUILD_ID = 'edforge-deploy-runner:build-abc-123';
const SAMPLE_BUILD_ARN = `arn:aws:codebuild:us-east-1:${SAMPLE_ACCOUNT}:build/${SAMPLE_BUILD_ID}`;

const cfg: Config = {
  projectName: 'edforge-deploy-runner',
  profile: 'prod',
  repository: 'example-owner/example-repo',
  allowedLogin: 'example-owner',
  controlIssue: 1585,
  secretParam: '/edforge/prod/runner/webhook-secret',
  tokenParam: '/edforge/prod/runner/github-token',
  maxCommentAgeSeconds: 300,
};

function fakeDeps(builds: BuildInfo[] = []) {
  const comments: Array<{ issue: number; body: string; token: string }> = [];
  const requestedIds: string[][] = [];
  const logs: string[] = [];
  const deps: Deps = {
    getParameter: async (name) => (name === cfg.tokenParam ? 'gh-token' : 'webhook-secret'),
    startBuild: async () => {
      throw new Error('unexpected startBuild');
    },
    getBuilds: async (ids) => {
      requestedIds.push(ids);
      return builds.filter((b) => ids.includes(b.id));
    },
    recentBuildIds: async () => [],
    postComment: async (issue, body, token) => {
      comments.push({ issue, body, token });
    },
    now: () => START_MS + 180_000,
    log: (m) => logs.push(m),
  };
  return { deps, comments, requestedIds, logs };
}

function stateEvent(over: Partial<NonNullable<CodeBuildStateChangeEvent['detail']>> = {}): CodeBuildStateChangeEvent {
  return {
    source: 'aws.codebuild',
    'detail-type': 'CodeBuild Build State Change',
    detail: {
      'project-name': cfg.projectName,
      'build-status': 'SUCCEEDED',
      'build-id': SAMPLE_BUILD_ARN,
      ...over,
    },
  };
}

function runnerBuild(over: Partial<BuildInfo> = {}, env: Record<string, string> = {}): BuildInfo {
  return {
    id: SAMPLE_BUILD_ID,
    number: 14,
    projectName: cfg.projectName,
    status: 'SUCCEEDED',
    resolvedSourceVersion: SHA,
    startTimeMs: START_MS,
    endTimeMs: START_MS + 222_000, // 3m 42s
    env: {
      PROFILE: 'prod',
      MODE: 'diff',
      STACKS: 'all-basic-ordered',
      GIT_REF: 'main',
      TRIGGER_DELIVERY_ID: 'abcdef01-0001',
      ...env,
    },
    ...over,
  };
}

describe('isCodeBuildStateChangeEvent', () => {
  it('recognizes CodeBuild state-change events and rejects HTTP Function URL events', () => {
    expect(isCodeBuildStateChangeEvent(stateEvent())).toBe(true);
    expect(
      isCodeBuildStateChangeEvent({
        source: 'aws.codebuild',
        'detail-type': 'CodeBuild Build State Change',
        requestContext: { http: { method: 'POST' } },
      }),
    ).toBe(false);
    expect(isCodeBuildStateChangeEvent({ requestContext: { http: { method: 'POST' } }, body: '{}' })).toBe(false);
    expect(isCodeBuildStateChangeEvent(null)).toBe(false);
  });
});

describe('extractBuildId', () => {
  it('extracts short build id from a CodeBuild ARN or short id for the matching project', () => {
    expect(extractBuildId(SAMPLE_BUILD_ARN, cfg.projectName)).toBe(SAMPLE_BUILD_ID);
    expect(extractBuildId(SAMPLE_BUILD_ID, cfg.projectName)).toBe(SAMPLE_BUILD_ID);
  });

  it('rejects mismatched projects and malformed ids', () => {
    expect(
      extractBuildId(`arn:aws:codebuild:us-east-1:${SAMPLE_ACCOUNT}:build/other-project:abc`, cfg.projectName),
    ).toBeNull();
    expect(extractBuildId('other-project:abc', cfg.projectName)).toBeNull();
    expect(extractBuildId('not-a-build-id', cfg.projectName)).toBeNull();
    expect(extractBuildId(undefined, cfg.projectName)).toBeNull();
  });
});

describe('formatDuration', () => {
  it('formats seconds, minutes, and hours from start/end timestamps', () => {
    expect(formatDuration({ startTimeMs: START_MS, endTimeMs: START_MS + 45_000 })).toBe('45s');
    expect(formatDuration({ startTimeMs: START_MS, endTimeMs: START_MS + 222_000 })).toBe('3m 42s');
    expect(formatDuration({ startTimeMs: START_MS, endTimeMs: START_MS + 3_725_000 })).toBe('1h 2m 5s');
  });

  it('falls back to phase durations and n/a when timestamps are absent', () => {
    expect(
      formatDuration({
        phases: [{ durationInSeconds: 12 }, { durationInSeconds: 63 }],
      }),
    ).toBe('1m 15s');
    expect(formatDuration({})).toBe('n/a');
  });
});

describe('parseDiffSummary and sanitizeComment', () => {
  it('parses only allowlisted stack diff entries and drops untrusted tokens', () => {
    const raw = [
      'shared-infra-stack:+0~2-0:pass',
      'tenant-template-stack-basic:+1~3-0:pass',
      'controlplane-stack:+0~1-0:pass',
      'evil:arn:aws:iam::000000000000:role/admin:pass',
      'analytics-stack:n/a:fail',
    ].join(';');
    expect(parseDiffSummary(raw)).toEqual([
      { stack: 'shared-infra-stack', counts: '+0 ~2 -0', gate: 'pass' },
      { stack: 'tenant-template-stack-basic', counts: '+1 ~3 -0', gate: 'pass' },
      { stack: 'analytics-stack', counts: 'n/a', gate: 'fail' },
    ]);
  });

  it('parses only a strictly structured deploy receipt', () => {
    expect(parseDeployReceipt('health=ok;smoke=7/7;verdict=GREEN')).toEqual({ health: 'ok', smoke: '7/7', verdict: 'GREEN' });
    expect(parseDeployReceipt('health=ok;smoke=missing;verdict=RED')).toEqual({ health: 'ok', smoke: 'missing', verdict: 'RED' });
    expect(parseDeployReceipt('health=ok;smoke=7/7;verdict=GREEN;note=arn:aws:iam::x')).toBeNull();
    expect(parseDeployReceipt('health=ok;smoke=https://host;verdict=GREEN')).toBeNull();
    expect(parseDeployReceipt(undefined)).toBeNull();
  });

  it('redacts accidental ARNs, 12-digit account ids, and emails', () => {
    const text = `arn:aws:iam::${SAMPLE_ACCOUNT}:role/x acct ${SAMPLE_ACCOUNT} user@example.invalid`;
    const clean = sanitizeComment(text);
    expect(clean).not.toContain(SAMPLE_ACCOUNT);
    expect(clean).not.toContain('arn:aws:');
    expect(clean).not.toContain('user@example.invalid');
  });
});

describe('handleBuildStateChange', () => {
  it('posts a sanitized diff SUCCEEDED comment with stack-change summary and run command', async () => {
    const build = runnerBuild({
      exportedEnv: {
        DIFF_SUMMARY: 'shared-infra-stack:+0~2-0:pass;tenant-template-stack-basic:+1~3-0:pass',
      },
    });
    const { deps, comments, requestedIds } = fakeDeps([build]);

    const res = await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(res).toEqual({ commented: true, buildId: SAMPLE_BUILD_ID });
    expect(requestedIds).toEqual([[SAMPLE_BUILD_ID]]);
    expect(comments).toHaveLength(1);
    expect(comments[0].issue).toBe(1585);
    expect(comments[0].token).toBe('gh-token');

    const body = comments[0].body;
    expect(body).toContain('**diff** build #14 `edforge-deploy-runner:build-abc-123`');
    expect(body).toContain('**SUCCEEDED**');
    expect(body).toContain('duration `3m 42s`');
    expect(body).toContain(`Commit: \`${SHA.slice(0, 12)}\``);
    expect(body).toContain('Stacks: `shared-infra-stack, tenant-template-stack-basic`');
    expect(body).toContain('- `shared-infra-stack`: `+0 ~2 -0` (gates: pass)');
    expect(body).toContain('- `tenant-template-stack-basic`: `+1 ~3 -0` (gates: pass)');
    expect(body).toContain('`/deploy run all-basic-ordered edforge-deploy-runner:build-abc-123`');
    expect(body).not.toContain(SAMPLE_ACCOUNT);
    expect(body).not.toContain('arn:aws:');
  });

  it('posts a clean diff SUCCEEDED comment even when DIFF_SUMMARY is absent', async () => {
    const { deps, comments } = fakeDeps([runnerBuild()]);
    const res = await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(res.commented).toBe(true);
    expect(comments[0].body).not.toContain('Stack diff summary:');
    expect(comments[0].body).toContain('`/deploy run all-basic-ordered edforge-deploy-runner:build-abc-123`');
  });

  it('posts a sanitized deploy SUCCEEDED comment with DIFF_BUILD_ID lineage and no run prompt', async () => {
    const build = runnerBuild(
      { number: 15 },
      { MODE: 'deploy', DIFF_BUILD_ID: 'edforge-deploy-runner:diff-001' },
    );
    const { deps, comments } = fakeDeps([build]);

    const res = await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(res.commented).toBe(true);
    const body = comments[0].body;
    expect(body).toContain('**deploy** build #15 `edforge-deploy-runner:build-abc-123`');
    expect(body).toContain('**SUCCEEDED**');
    expect(body).toContain('Diff build: `edforge-deploy-runner:diff-001`');
    expect(body).not.toContain('/deploy run');
  });

  it('reports the deploy receipt as a GREEN verdict with health and smoke counts', async () => {
    const build = runnerBuild(
      { exportedEnv: { DIFF_SUMMARY: '', DEPLOY_RECEIPT: 'health=ok;smoke=7/7;verdict=GREEN' } },
      { MODE: 'deploy', DIFF_BUILD_ID: 'edforge-deploy-runner:diff-001' },
    );
    const { deps, comments } = fakeDeps([build]);
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(comments[0].body).toContain('Health: `ok` · Smoke: `7/7` · Verdict: **GREEN**');
  });

  it('reports a failed smoke as RED', async () => {
    const build = runnerBuild(
      { status: 'FAILED', exportedEnv: { DEPLOY_RECEIPT: 'health=ok;smoke=6/7;verdict=RED' } },
      { MODE: 'deploy' },
    );
    const { deps, comments } = fakeDeps([build]);
    await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, deps);
    expect(comments[0].body).toContain('Health: `ok` · Smoke: `6/7` · Verdict: **RED**');
  });

  it('forces RED when the build did not succeed or the receipt is missing or malformed', async () => {
    const stale = runnerBuild(
      { status: 'FAILED', exportedEnv: { DEPLOY_RECEIPT: 'health=ok;smoke=7/7;verdict=GREEN' } },
      { MODE: 'deploy' },
    );
    const a = fakeDeps([stale]);
    await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, a.deps);
    expect(a.comments[0].body).toContain('Verdict: **RED**');

    const malformed = runnerBuild({ exportedEnv: { DEPLOY_RECEIPT: 'verdict=GREEN' } }, { MODE: 'deploy' });
    const b = fakeDeps([malformed]);
    await handleBuildStateChange(stateEvent(), cfg, b.deps);
    expect(b.comments[0].body).toContain('Health: `n/a` · Smoke: `n/a` · Verdict: **RED**');
  });

  it('adds no receipt line to diff builds', async () => {
    const { deps, comments } = fakeDeps([runnerBuild()]);
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(comments[0].body).not.toContain('Verdict:');
  });

  it('surfaces only the failed phase name on FAILED and handles STOPPED cleanly', async () => {
    const failed = runnerBuild({
      status: 'FAILED',
      phases: [
        { phaseType: 'INSTALL', phaseStatus: 'SUCCEEDED', durationInSeconds: 10 },
        { phaseType: 'BUILD', phaseStatus: 'FAILED', durationInSeconds: 80 },
      ],
    });
    const f = fakeDeps([failed]);
    await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, f.deps);
    expect(f.comments[0].body).toContain('**FAILED** (phase: `BUILD`)');
    expect(f.comments[0].body).not.toContain('/deploy run');

    const stopped = runnerBuild({ status: 'STOPPED' });
    const s = fakeDeps([stopped]);
    await handleBuildStateChange(stateEvent({ 'build-status': 'STOPPED' }), cfg, s.deps);
    expect(s.comments[0].body).toContain('**STOPPED**');
  });

  it.each([
    ['non-terminal status', stateEvent({ 'build-status': 'IN_PROGRESS' }), [runnerBuild()], 'non_terminal_status'],
    ['wrong project in event', stateEvent({ 'project-name': 'other' }), [runnerBuild()], 'wrong_project'],
    ['malformed build id', stateEvent({ 'build-id': 'bad-id' }), [runnerBuild()], 'invalid_build_id'],
    ['build missing from BatchGetBuilds', stateEvent(), [], 'build_not_found'],
    ['manual Console build (missing PROFILE)', stateEvent(), [runnerBuild({}, { PROFILE: '' })], 'wrong_or_missing_profile'],
    ['another profile', stateEvent(), [runnerBuild({}, { PROFILE: 'staging' })], 'wrong_or_missing_profile'],
    ['non-runner mode', stateEvent(), [runnerBuild({}, { MODE: 'shell' })], 'invalid_mode'],
    ['non-allowlisted stacks', stateEvent(), [runnerBuild({}, { STACKS: 'controlplane-stack' })], 'invalid_stacks'],
  ])('ignores %s cleanly without posting', async (_label, event, builds, expectedReason) => {
    const { deps, comments } = fakeDeps(builds as BuildInfo[]);
    const res = await handleBuildStateChange(event, cfg, deps);
    expect(res.commented).toBe(false);
    expect(res.reason).toBe(expectedReason);
    expect(comments).toHaveLength(0);
  });
});
