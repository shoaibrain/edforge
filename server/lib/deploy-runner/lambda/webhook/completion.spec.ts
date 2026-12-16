import {
  type CodeBuildStateChangeEvent,
  extractBuildId,
  formatLogTail,
  formatDuration,
  handleBuildStateChange,
  isCodeBuildStateChangeEvent,
  parseDeployReceipt,
  parseDiffSummary,
  parseRetestFailures,
  parseRetestReceipt,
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
  switchParam: '/edforge/prod/runner/auto-deploy',
  maxCommentAgeSeconds: 300,
};

function fakeDeps(builds: BuildInfo[] = [], opts: { switchValue?: string; mainSha?: string } = {}) {
  const started: Array<{ sourceVersion: string; env: Record<string, string> }> = [];
  const comments: Array<{ issue: number; body: string; token: string }> = [];
  const requestedIds: string[][] = [];
  const logs: string[] = [];
  const deps: Deps = {
    getParameter: async (name) => (name === cfg.tokenParam ? 'gh-token' : 'webhook-secret'),
    putRecord: async () => undefined,
    getSwitch: async () => opts.switchValue ?? '',
    githubGet: async <T,>(path: string) => {
      if (path.endsWith('/git/ref/heads/main')) return { object: { sha: opts.mainSha ?? SHA } } as T;
      throw new Error(`unexpected githubGet ${path}`);
    },
    startBuild: async (input) => {
      if (opts.switchValue === undefined) throw new Error('unexpected startBuild');
      started.push(input);
      return { id: 'edforge-deploy-runner:next-build', number: 99, env: input.env };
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
  return { deps, comments, requestedIds, logs, started };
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

  it('posts an inspect result as counts only, drops unsafe lines, and never chains', async () => {
    const build = runnerBuild(
      {
        exportedEnv: {
          INSPECT_RESULT: `queue edforge-finance-webhook-dlq visible=3 inflight=0|table edforge-finance-basic gsi=GSI4 status=ACTIVE items=0|leak ${SAMPLE_ACCOUNT} <script>|`,
        },
      },
      { MODE: 'inspect', INSPECT_CHECK: 'dlq' },
    );
    const { deps, comments, started } = fakeDeps([build], { switchValue: 'on' });
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(started).toHaveLength(0);
    expect(comments[0].body).toContain('**inspect** build #14');
    expect(comments[0].body).toContain('queue edforge-finance-webhook-dlq visible=3 inflight=0');
    expect(comments[0].body).toContain('gsi=GSI4 status=ACTIVE items=0');
    expect(comments[0].body).not.toContain('<script>');
    expect(comments[0].body).not.toContain(SAMPLE_ACCOUNT);
  });

  it('reports a retest receipt with smoke and role counts', async () => {
    const build = runnerBuild(
      { exportedEnv: { RETEST_RECEIPT: 'smoke=7/7;roles=103/103;verdict=GREEN' } },
      { MODE: 'retest', RETEST_OF: 'edforge-deploy-runner:deploy-001' },
    );
    const { deps, comments } = fakeDeps([build]);
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(comments[0].body).toContain('**retest** build #14');
    expect(comments[0].body).toContain('Retest of: `edforge-deploy-runner:deploy-001`');
    expect(comments[0].body).toContain('Smoke: `7/7` · Roles: `103/103` · Verdict: **GREEN**');
    expect(comments[0].body).not.toContain('/deploy run');
  });

  it('forces a retest RED when the build failed or the receipt is missing', async () => {
    const failed = runnerBuild(
      { status: 'FAILED', exportedEnv: { RETEST_RECEIPT: 'smoke=7/7;roles=103/103;verdict=GREEN' } },
      { MODE: 'retest' },
    );
    const a = fakeDeps([failed]);
    await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, a.deps);
    expect(a.comments[0].body).toContain('Verdict: **RED**');
    const missing = runnerBuild({}, { MODE: 'retest' });
    const b = fakeDeps([missing]);
    await handleBuildStateChange(stateEvent(), cfg, b.deps);
    expect(b.comments[0].body).toContain('Smoke: `n/a` · Roles: `n/a` · Verdict: **RED**');
  });

  it('parses only a strictly structured retest receipt', () => {
    expect(parseRetestReceipt('smoke=7/7;roles=missing;verdict=RED')).toEqual({ smoke: '7/7', roles: 'missing', verdict: 'RED' });
    expect(parseRetestReceipt('smoke=7/7;roles=1/1;verdict=GREEN;x=1')).toBeNull();
    expect(parseRetestReceipt(undefined)).toBeNull();
  });

  it('lists the failed retest checks in the comment, keeping only route-shaped lines, at most 30', async () => {
    const many = Array.from({ length: 40 }, (_, i) => `teacher GET /finance/x${i} 200 (want deny)`);
    const raw = ['parent GET /finance/schools/{schoolId}/payments 200 (want deny)', 'a@b.com GET /x 200', '<email> GET /y 200', ...many].join('|');
    const build = runnerBuild(
      { status: 'FAILED', exportedEnv: { RETEST_RECEIPT: 'smoke=7/7;roles=81/149;verdict=RED', RETEST_FAILURES: raw } },
      { MODE: 'retest' },
    );
    const { deps, comments } = fakeDeps([build]);
    await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, deps);
    expect(comments[0].body).toContain('Failed checks (role, route, status):');
    expect(comments[0].body).toContain('parent GET /finance/schools/{schoolId}/payments 200 (want deny)');
    expect(comments[0].body).not.toContain('a@b.com');
    expect(comments[0].body).not.toContain('<email>');
    expect(comments[0].body).not.toContain('/finance/x29');
    expect(parseRetestFailures(raw)).toHaveLength(30);
    expect(parseRetestFailures(undefined)).toEqual([]);
  });

  it('shows the publish failure reason when it is a short safe string, and drops anything else', async () => {
    for (const [raw, shown] of [['shared-types npm publish EOTP', true], ['shared-types token=abc<script>', false]] as const) {
      const build = runnerBuild({ status: 'FAILED', exportedEnv: { PUBLISH_FAILURE: raw } }, { MODE: 'publish' });
      const { deps, comments } = fakeDeps([build]);
      await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, deps);
      expect(comments[0].body.includes('Reason: `shared-types npm publish EOTP`')).toBe(shown);
      expect(comments[0].body).not.toContain('<script>');
    }
  });

  it('starts a retest after a GREEN deploy, notes it, and copies the result to the merged PR', async () => {
    const build = runnerBuild(
      { exportedEnv: { DEPLOY_RECEIPT: 'health=ok;smoke=7/7;verdict=GREEN' } },
      { MODE: 'deploy', DIFF_BUILD_ID: 'edforge-deploy-runner:diff-001', TRIGGER_PR: '1812', AUTO_CHAIN: 'true' },
    );
    const { deps, comments, started } = fakeDeps([build], { switchValue: 'on' });
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(started).toHaveLength(1);
    expect(started[0].env).toMatchObject({ MODE: 'retest', RETEST_OF: SAMPLE_BUILD_ID, TRIGGER_PR: '1812' });
    expect(comments.map((c) => c.issue)).toEqual([1585, 1812]);
    expect(comments[0].body).toContain('Retest started: build #99');
    expect(comments[1].body).toBe(comments[0].body);
  });

  it('starts no retest and posts no PR comment while the switch is off', async () => {
    const build = runnerBuild(
      { exportedEnv: { DEPLOY_RECEIPT: 'health=ok;smoke=7/7;verdict=GREEN' } },
      { MODE: 'deploy', DIFF_BUILD_ID: 'edforge-deploy-runner:diff-001' },
    );
    const { deps, comments, started } = fakeDeps([build], { switchValue: 'off' });
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(started).toHaveLength(0);
    expect(comments.map((c) => c.issue)).toEqual([1585]);
    expect(comments[0].body).not.toContain('Retest');
  });

  it('explains on the control issue and the PR why an auto diff was not deployed', async () => {
    const build = runnerBuild(
      {
        exportedEnv: {
          DIFF_SUMMARY: 'shared-infra-stack:+1~2-1:pass;tenant-template-stack-basic:+0~10-0:pass',
          DIFF_CLASS: 'shared-infra-stack:other;tenant-template-stack-basic:function-only',
        },
      },
      { AUTO_CHAIN: 'true', TRIGGER_PR: '1812' },
    );
    const { deps, comments, started } = fakeDeps([build], { switchValue: 'on' });
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(started).toHaveLength(0);
    expect(comments.map((c) => c.issue)).toEqual([1585, 1812]);
    expect(comments[0].body).toContain('/deploy run all-basic-ordered');
    expect(comments[0].body).toContain('Not auto-deployed: `shared-infra-stack` changes more than function code (other)');
  });

  it('still posts the completion comment when the automatic step throws', async () => {
    const build = runnerBuild(
      { exportedEnv: { DEPLOY_RECEIPT: 'health=ok;smoke=7/7;verdict=GREEN' } },
      { MODE: 'deploy', DIFF_BUILD_ID: 'edforge-deploy-runner:diff-001' },
    );
    const { deps, comments } = fakeDeps([build], { switchValue: 'on' });
    deps.startBuild = async () => {
      throw new Error('boom');
    };
    await handleBuildStateChange(stateEvent(), cfg, deps);
    expect(comments[0].body).toContain('Verdict: **GREEN**');
    expect(comments[0].body).toContain('The automatic next step failed');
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

describe('failed build log tail', () => {
  const tail = [
    '[Container] 2026/12/16 06:01:02 Running command bash scripts/deploy/codebuild-run.sh diff',
    'Error: Stack shared-infra-stack drifted (see above)',
    'TOKEN=abcdefghijklmnopqrstuvwxyz0123456789',
    'contact owner@example.com about arn:aws:iam::000000000000:role/x',
    'x'.repeat(40),
    '\u001b[31mred line failed\u001b[0m',
    '',
    'user ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD fails',
  ];

  it('keeps plain lines and drops secrets, long tokens and odd characters', () => {
    const out = formatLogTail(tail);
    expect(out).toContain('Error: Stack shared-infra-stack drifted (see above)');
    expect(out).toContain('red line failed');
    expect(out.join('\n')).not.toMatch(/TOKEN|ghp_|owner@example|arn:aws|xxxxxxxx/);
  });

  it('redacts service hostnames, pool ids, uuids and jwts from every comment', () => {
    const text = [
      'ApiUrl = https://abc123def4.execute-api.ap-south-1.amazonaws.com/prod/',
      'login pilot.auth.ap-south-1.amazoncognito.com pool ap-south-1_AbCdEf123',
      'cdn d111111abcdef8.cloudfront.net tenant 3f2b9c1e-8a4d-4c1b-9e2f-0a1b2c3d4e5f',
      'jwt eyJhbGciOiJI.eyJzdWIiOiIx.sig school saraswati.edforge.app www.edforge.app',
    ].join('\n');
    const out = sanitizeComment(text);
    for (const leaked of ['execute-api', 'amazoncognito', 'ap-south-1_AbCdEf123', 'cloudfront', '3f2b9c1e', 'eyJhbGci', 'saraswati']) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain('www.edforge.app');
    expect(sanitizeComment('`/deploy run x edforge-deploy-runner:316df368-b8f1-4c0c-8f19-7ba0cead255e`')).toContain('edforge-deploy-runner:316df368-b8f1-4c0c-8f19-7ba0cead255e');
    expect(formatLogTail([text]).join('\n')).not.toContain('execute-api');
  });

  it('keeps only the last 25 safe lines', () => {
    const many = Array.from({ length: 80 }, (_, i) => `line ${i}`);
    const out = formatLogTail(many);
    expect(out).toHaveLength(25);
    expect(out[24]).toBe('line 79');
  });

  it('adds the tail to a failed build comment only', async () => {
    const failed = runnerBuild({ status: 'FAILED' });
    const a = fakeDeps([failed]);
    a.deps.getLogTail = async () => tail;
    await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, a.deps);
    expect(a.comments[0].body).toContain('Last log lines (redacted, safe characters only):');
    expect(a.comments[0].body).toContain('Error: Stack shared-infra-stack drifted');
    expect(a.comments[0].body).not.toContain('ghp_');
    const ok = fakeDeps([runnerBuild({})]);
    ok.deps.getLogTail = async () => {
      throw new Error('must not be called for a green build');
    };
    await handleBuildStateChange(stateEvent(), cfg, ok.deps);
    expect(ok.comments[0].body).not.toContain('Last log lines');
  });

  it('still posts the comment when reading the log fails', async () => {
    const f = fakeDeps([runnerBuild({ status: 'FAILED' })]);
    f.deps.getLogTail = async () => {
      throw new Error('denied');
    };
    await handleBuildStateChange(stateEvent({ 'build-status': 'FAILED' }), cfg, f.deps);
    expect(f.comments).toHaveLength(1);
    expect(f.comments[0].body).not.toContain('Last log lines');
  });
});
