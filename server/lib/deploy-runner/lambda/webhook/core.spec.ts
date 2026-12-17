import { createHmac } from 'crypto';
import {
  type BuildInfo,
  type Config,
  type Deps,
  type HttpRequest,
  CommandError,
  handleAgentTrigger,
  handleRequest,
  isAgentTriggerEvent,
  normalizeStacks,
  parseCommand,
  signatureValid,
} from './core';

const SECRET = 'test-webhook-secret';
const NOW = Date.parse('2026-11-28T05:00:00Z');
const SHA = 'a'.repeat(40);

const cfg: Config = {
  projectName: 'edforge-deploy-runner',
  profile: 'prod',
  repository: 'example-owner/example-repo',
  allowedLogin: 'example-owner',
  controlIssue: 42,
  secretParam: '/edforge/prod/runner/webhook-secret',
  tokenParam: '/edforge/prod/runner/github-token',
  switchParam: '/edforge/prod/runner/auto-deploy',
  maxCommentAgeSeconds: 300,
};

function fakeDeps(builds: BuildInfo[] = []) {
  const started: Array<{ sourceVersion: string; env: Record<string, string>; computeType?: string }> = [];
  const replies: string[] = [];
  const records = new Map<string, string>();
  let replyFails = false;
  const deps: Deps = {
    getParameter: async (name) => (name === cfg.secretParam ? SECRET : 'gh-token'),
    putRecord: async (name, value) => {
      records.set(name, value);
    },
    getSwitch: async (name) => records.get(name) ?? '',
    githubGet: async () => {
      throw new Error('unexpected githubGet');
    },
    startBuild: async (input) => {
      started.push(input);
      return { id: 'edforge-deploy-runner:new-build', number: 9, env: input.env };
    },
    getBuilds: async (ids) => builds.filter((b) => ids.includes(b.id)),
    recentBuildIds: async () => builds.map((b) => b.id),
    postComment: async (_issue, body) => {
      if (replyFails) throw new Error('boom');
      replies.push(body);
    },
    now: () => NOW,
    log: () => undefined,
  };
  return { deps, started, replies, records, failReplies: () => (replyFails = true) };
}

function commentPayload(overrides: Record<string, unknown> = {}, comment: Record<string, unknown> = {}) {
  return {
    action: 'created',
    repository: { full_name: cfg.repository },
    sender: { login: cfg.allowedLogin },
    issue: { number: cfg.controlIssue },
    comment: {
      id: 1001,
      body: '/deploy diff all-basic-ordered',
      created_at: new Date(NOW - 10_000).toISOString(),
      author_association: 'OWNER',
      user: { login: cfg.allowedLogin },
      ...comment,
    },
    ...overrides,
  };
}

function signed(payload: unknown, opts: { event?: string; delivery?: string; secret?: string } = {}): HttpRequest {
  const body = JSON.stringify(payload);
  const sig = createHmac('sha256', opts.secret ?? SECRET).update(body).digest('hex');
  return {
    method: 'POST',
    body,
    headers: {
      'x-hub-signature-256': `sha256=${sig}`,
      'x-github-event': opts.event ?? 'issue_comment',
      'x-github-delivery': opts.delivery ?? 'abcdef01-0001',
    },
  };
}

const diffBuild = (over: Partial<BuildInfo> = {}, env: Record<string, string> = {}): BuildInfo => ({
  id: 'edforge-deploy-runner:diff-build',
  number: 6,
  projectName: cfg.projectName,
  status: 'SUCCEEDED',
  resolvedSourceVersion: SHA,
  env: { MODE: 'diff', PROFILE: 'prod', STACKS: 'all-basic-ordered', GIT_REF: 'main', ...env },
  ...over,
});

describe('signatureValid', () => {
  const body = '{"a":1}';
  const good = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
  it('accepts the right HMAC only', () => {
    expect(signatureValid(SECRET, body, good)).toBe(true);
    expect(signatureValid('other-secret', body, good)).toBe(false);
    expect(signatureValid(SECRET, `${body} `, good)).toBe(false);
    expect(signatureValid(SECRET, body, undefined)).toBe(false);
    expect(signatureValid(SECRET, body, 'sha1=abc')).toBe(false);
    expect(signatureValid(SECRET, body, `${good}00`)).toBe(false);
  });
});

describe('parseCommand / normalizeStacks', () => {
  it('parses diff with defaults, ref and flags', () => {
    expect(parseCommand('/deploy diff all-basic-ordered')).toEqual({
      kind: 'diff', stacks: 'all-basic-ordered', ref: 'main', allowIam: false, allowDdb: false,
    });
    expect(parseCommand('/deploy diff identity,analytics-stack release/1.2 --allow-iam-changes\nwhy: new route')).toEqual({
      kind: 'diff', stacks: 'identity,analytics-stack', ref: 'release/1.2', allowIam: true, allowDdb: false,
    });
    expect(parseCommand('/deploy diff tenant-basic --allow-ddb-changes')).toMatchObject({ ref: 'main', allowDdb: true });
  });

  it('parses run', () => {
    expect(parseCommand('/deploy run all-basic-ordered edforge-deploy-runner:abc-123')).toEqual({
      kind: 'run', stacks: 'all-basic-ordered', diffBuildId: 'edforge-deploy-runner:abc-123',
    });
  });

  it('ignores comments that are not commands', () => {
    expect(parseCommand('Looks good, shipping after lunch')).toBeNull();
    expect(parseCommand('/deployment notes')).toBeNull();
  });

  it('rejects malformed commands, unknown stacks and controlplane', () => {
    for (const bad of [
      '/deploy',
      '/deploy diff',
      '/deploy diff all-basic-ordered; rm -rf /',
      '/deploy diff all-basic-ordered -x',
      '/deploy run all-basic-ordered',
      '/deploy run all-basic-ordered edforge-deploy-runner:abc --allow-iam-changes',
      '/deploy diff controlplane-stack',
      '/deploy diff bogus-stack',
    ]) {
      expect(() => parseCommand(bad)).toThrow(CommandError);
    }
  });

  it('expands presets and de-duplicates in order', () => {
    expect(normalizeStacks('identity,all-basic-ordered,finance')).toEqual([
      'tenant-template-stack-basic',
      'shared-infra-stack',
    ]);
  });
});

describe('handleRequest refusals', () => {
  it('405 on non-POST', async () => {
    const { deps, started } = fakeDeps();
    expect((await handleRequest({ ...signed(commentPayload()), method: 'GET' }, cfg, deps)).statusCode).toBe(405);
    expect(started).toHaveLength(0);
  });

  it('401 on a bad or missing signature', async () => {
    const { deps, started, replies } = fakeDeps();
    expect((await handleRequest(signed(commentPayload(), { secret: 'wrong' }), cfg, deps)).statusCode).toBe(401);
    const unsigned = signed(commentPayload());
    delete unsigned.headers['x-hub-signature-256'];
    expect((await handleRequest(unsigned, cfg, deps)).statusCode).toBe(401);
    expect(started).toHaveLength(0);
    expect(replies).toHaveLength(0);
  });

  it('answers ping and ignores other events and actions', async () => {
    const { deps, started } = fakeDeps();
    expect((await handleRequest(signed({ zen: 'hi' }, { event: 'ping' }), cfg, deps)).statusCode).toBe(200);
    expect((await handleRequest(signed(commentPayload(), { event: 'push' }), cfg, deps)).statusCode).toBe(204);
    expect((await handleRequest(signed(commentPayload({ action: 'edited' })), cfg, deps)).statusCode).toBe(204);
    expect(started).toHaveLength(0);
  });

  it('routes a signed pull_request event to the auto chain and refuses an unsigned one', async () => {
    const merged = {
      action: 'closed',
      repository: { full_name: cfg.repository },
      sender: { login: cfg.allowedLogin },
      pull_request: {
        number: 7,
        merged: true,
        merge_commit_sha: SHA,
        base: { ref: 'main' },
        head: { sha: 'c'.repeat(40) },
        merged_by: { login: cfg.allowedLogin },
      },
    };
    const { deps, started } = fakeDeps();
    expect((await handleRequest(signed(merged, { event: 'pull_request', secret: 'wrong' }), cfg, deps)).statusCode).toBe(401);
    // Switch off (fake getSwitch returns ''): accepted, nothing started.
    expect((await handleRequest(signed(merged, { event: 'pull_request' }), cfg, deps)).statusCode).toBe(204);
    expect((await handleRequest(signed(merged, { event: 'pull_request', delivery: 'x' }), cfg, deps)).statusCode).toBe(400);
    expect(started).toHaveLength(0);
  });

  it('403 for another repository, author, sender or a non-owner, without replying', async () => {
    const cases = [
      commentPayload({ repository: { full_name: 'someone/else' } }),
      commentPayload({}, { user: { login: 'intruder' } }),
      commentPayload({ sender: { login: 'intruder' } }),
      commentPayload({}, { author_association: 'COLLABORATOR' }),
    ];
    for (const payload of cases) {
      const { deps, started, replies } = fakeDeps();
      expect((await handleRequest(signed(payload), cfg, deps)).statusCode).toBe(403);
      expect(started).toHaveLength(0);
      expect(replies).toHaveLength(0);
    }
  });

  it('ignores other issues and refuses stale or future comments', async () => {
    const { deps, started } = fakeDeps();
    expect((await handleRequest(signed(commentPayload({ issue: { number: 7 } })), cfg, deps)).statusCode).toBe(204);
    const stale = commentPayload({}, { created_at: new Date(NOW - 301_000).toISOString() });
    expect((await handleRequest(signed(stale), cfg, deps)).statusCode).toBe(409);
    const future = commentPayload({}, { created_at: new Date(NOW + 120_000).toISOString() });
    expect((await handleRequest(signed(future), cfg, deps)).statusCode).toBe(409);
    expect(started).toHaveLength(0);
  });

  it('400 on a bad delivery id or payload', async () => {
    const { deps } = fakeDeps();
    expect((await handleRequest(signed(commentPayload(), { delivery: 'not a delivery!' }), cfg, deps)).statusCode).toBe(400);
    const body = 'not json';
    const sig = createHmac('sha256', SECRET).update(body).digest('hex');
    const req: HttpRequest = {
      method: 'POST',
      body,
      headers: { 'x-hub-signature-256': `sha256=${sig}`, 'x-github-event': 'issue_comment', 'x-github-delivery': 'abcdef12' },
    };
    expect((await handleRequest(req, cfg, deps)).statusCode).toBe(400);
  });

  it('ignores ordinary comments and replies with usage on a bad command', async () => {
    const plain = fakeDeps();
    expect((await handleRequest(signed(commentPayload({}, { body: 'nice work' })), cfg, plain.deps)).statusCode).toBe(204);
    expect(plain.replies).toHaveLength(0);

    const bad = fakeDeps();
    const res = await handleRequest(signed(commentPayload({}, { body: '/deploy diff controlplane-stack' })), cfg, bad.deps);
    expect(res.statusCode).toBe(400);
    expect(bad.started).toHaveLength(0);
    expect(bad.replies[0]).toMatch(/not in the runner allowlist/);
  });

  it('refuses a delivery that already started a build', async () => {
    const delivery = 'abcdef01-0002';
    const { deps, started } = fakeDeps([
      { id: 'edforge-deploy-runner:earlier', env: { TRIGGER_DELIVERY_ID: delivery } },
    ]);
    const res = await handleRequest(signed(commentPayload(), { delivery }), cfg, deps);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('duplicate');
    expect(started).toHaveLength(0);
  });
});

describe('handleRequest /deploy diff', () => {
  it('starts a diff build and replies with the run command', async () => {
    const { deps, started, replies } = fakeDeps();
    const res = await handleRequest(signed(commentPayload()), cfg, deps);
    expect(res.statusCode).toBe(202);
    expect(started).toEqual([
      {
        sourceVersion: 'main',
        env: {
          PROFILE: 'prod',
          STACKS: 'all-basic-ordered',
          MODE: 'diff',
          GIT_REF: 'main',
          ALLOW_IAM_CHANGES: 'false',
          ALLOW_DDB_CHANGES: 'false',
          TRIGGER_DELIVERY_ID: 'abcdef01-0001',
          TRIGGER_COMMENT_ID: '1001',
        },
      },
    ]);
    expect(replies[0]).toContain('`/deploy run all-basic-ordered edforge-deploy-runner:new-build`');
  });

  it('passes ref and allow flags through', async () => {
    const { deps, started, replies } = fakeDeps();
    const body = '/deploy diff identity feature/x --allow-iam-changes --allow-ddb-changes';
    await handleRequest(signed(commentPayload({}, { body })), cfg, deps);
    expect(started[0].sourceVersion).toBe('feature/x');
    expect(started[0].env).toMatchObject({ GIT_REF: 'feature/x', ALLOW_IAM_CHANGES: 'true', ALLOW_DDB_CHANGES: 'true' });
    expect(replies[0]).toMatch(/allow IAM \+ DynamoDB changes/);
  });

  it('still reports the build started when the reply fails', async () => {
    const { deps, started, failReplies } = fakeDeps();
    failReplies();
    expect((await handleRequest(signed(commentPayload()), cfg, deps)).statusCode).toBe(202);
    expect(started).toHaveLength(1);
  });
});

describe('handleRequest /deploy run', () => {
  const runBody = '/deploy run all-basic-ordered edforge-deploy-runner:diff-build';

  it('starts a deploy pinned to the diff build commit, stacks and flags', async () => {
    const { deps, started, replies } = fakeDeps([diffBuild({}, { ALLOW_IAM_CHANGES: 'true' })]);
    const res = await handleRequest(signed(commentPayload({}, { body: runBody })), cfg, deps);
    expect(res.statusCode).toBe(202);
    expect(started[0]).toEqual({
      sourceVersion: SHA,
      env: {
        PROFILE: 'prod',
        STACKS: 'all-basic-ordered',
        MODE: 'deploy',
        GIT_REF: 'main',
        DIFF_BUILD_ID: 'edforge-deploy-runner:diff-build',
        ALLOW_IAM_CHANGES: 'true',
        ALLOW_DDB_CHANGES: 'false',
        TRIGGER_DELIVERY_ID: 'abcdef01-0001',
        TRIGGER_COMMENT_ID: '1001',
      },
    });
    expect(replies[0]).toMatch(/Started \*\*deploy\*\*.*commit `aaaaaaaaaaaa`/);
  });

  it('accepts the same stacks spelled differently', async () => {
    const { deps, started } = fakeDeps([diffBuild()]);
    const body = '/deploy run shared-infra-stack,tenant-template-stack-basic edforge-deploy-runner:diff-build';
    expect((await handleRequest(signed(commentPayload({}, { body })), cfg, deps)).statusCode).toBe(202);
    expect(started[0].env.STACKS).toBe('all-basic-ordered');
  });

  it.each([
    ['not found', [], /not found/],
    ['failed', [diffBuild({ status: 'FAILED' })], /FAILED, not SUCCEEDED/],
    ['another project', [diffBuild({ projectName: 'other' })], /another project/],
    ['a deploy build', [diffBuild({}, { MODE: 'deploy' })], /not a diff build/],
    ['another profile', [diffBuild({}, { PROFILE: 'staging' })], /another profile/],
    ['no commit', [diffBuild({ resolvedSourceVersion: 'main' })], /no resolved commit/],
    ['other stacks', [diffBuild({}, { STACKS: 'analytics-stack' })], /covered `analytics-stack`/],
  ])('refuses a diff build that is %s', async (_name, builds, reason) => {
    const { deps, started, replies } = fakeDeps(builds as BuildInfo[]);
    const res = await handleRequest(signed(commentPayload({}, { body: runBody })), cfg, deps);
    expect(res.statusCode).toBe(409);
    expect(started).toHaveLength(0);
    expect(replies[0]).toMatch(reason as RegExp);
  });
});

describe('approve and inspect commands', () => {
  it('parses approve with the default and an explicit window, and refuses more than 240 minutes', () => {
    expect(parseCommand('/deploy approve edforge-deploy-runner:abc-1')).toEqual({ kind: 'approve', diffBuildId: 'edforge-deploy-runner:abc-1', minutes: 60 });
    expect(parseCommand('/deploy approve edforge-deploy-runner:abc-1 90')).toMatchObject({ minutes: 90 });
    expect(() => parseCommand('/deploy approve edforge-deploy-runner:abc-1 999')).toThrow(CommandError);
    expect(() => parseCommand('/deploy approve edforge-deploy-runner:abc-1 0')).toThrow(CommandError);
  });

  it('parses only the allowlisted inspect checks', () => {
    expect(parseCommand('/deploy inspect tables')).toEqual({ kind: 'inspect', check: 'tables' });
    expect(parseCommand('/deploy inspect cost')).toEqual({ kind: 'inspect', check: 'cost' });
    expect(parseCommand('/deploy inspect logs')).toEqual({ kind: 'inspect', check: 'logs' });
    expect(() => parseCommand('/deploy inspect items')).toThrow(CommandError);
  });

  it('acknowledges an owner approval without starting a build', async () => {
    const { deps, started, replies } = fakeDeps();
    const body = '/deploy approve edforge-deploy-runner:abc-1 45';
    const res = await handleRequest(signed(commentPayload({}, { body })), cfg, deps);
    expect(res.statusCode).toBe(200);
    expect(started).toHaveLength(0);
    expect(replies[0]).toContain('45 minutes');
  });

  it('ignores an approval from anyone but the owner', async () => {
    const { deps, started, replies } = fakeDeps();
    const payload = commentPayload({ sender: { login: 'intruder' } }, { user: { login: 'intruder' }, body: '/deploy approve edforge-deploy-runner:abc-1' });
    const res = await handleRequest(signed(payload), cfg, deps);
    expect(res.statusCode).toBe(403);
    expect(started).toHaveLength(0);
    expect(replies).toHaveLength(0);
  });
});

describe('handleAgentTrigger', () => {
  const ev = (agentTrigger: Record<string, string>) => ({ agentTrigger });
  const good = { requester: 'deploy thread', command: '/deploy diff tenant-template-stack-basic main' };

  it('recognises only the agent payload', () => {
    expect(isAgentTriggerEvent(ev(good))).toBe(true);
    expect(isAgentTriggerEvent({ body: '{}' })).toBe(false);
  });

  it('starts a diff and posts the trail', async () => {
    const { deps, started, replies } = fakeDeps();
    const res = await handleAgentTrigger(ev(good), cfg, deps);
    expect(res.statusCode).toBe(202);
    expect(started).toHaveLength(1);
    expect(started[0].env).toMatchObject({ MODE: 'diff', STACKS: 'tenant-template-stack-basic', GIT_REF: 'main', ALLOW_IAM_CHANGES: 'false', ALLOW_DDB_CHANGES: 'false' });
    expect(started[0].env.TRIGGER_DELIVERY_ID).toMatch(/^agent-/);
    expect(replies[0]).toContain('Agent trigger by deploy thread');
    expect(replies[1]).toContain('Started **diff** build');
  });

  describe('run inside an owner approval (DR-059)', () => {
    const MERGE = 'a'.repeat(40);
    const HEAD = 'c0ffee' + '0'.repeat(34);
    const PREV = 'd'.repeat(40);
    const DIFF_ID = 'edforge-deploy-runner:diff-build-1';
    const runCmd = { ...good, command: `/deploy run all-basic-ordered ${DIFF_ID}` };
    const prior = {
      id: 'edforge-deploy-runner:green-0',
      number: 1,
      projectName: cfg.projectName,
      status: 'SUCCEEDED',
      resolvedSourceVersion: PREV,
      startTimeMs: 0,
      env: { MODE: 'deploy', PROFILE: 'prod', STACKS: 'all-basic-ordered' },
    } as BuildInfo;
    const approveName = `/edforge/prod/runner/approvals/${DIFF_ID.replace(':', '_')}`;
    const record = (over: Record<string, unknown> = {}) => JSON.stringify({ exp: NOW + 25 * 60_000, used: false, ...over });
    const goodDiff = (over: Partial<BuildInfo> = {}, exported: Record<string, string> = {}): BuildInfo => ({
      id: DIFF_ID,
      number: 11,
      projectName: cfg.projectName,
      status: 'SUCCEEDED',
      resolvedSourceVersion: MERGE,
      startTimeMs: 1000,
      env: { MODE: 'diff', PROFILE: 'prod', STACKS: 'all-basic-ordered', ALLOW_IAM_CHANGES: 'false', ALLOW_DDB_CHANGES: 'false' },
      exportedEnv: {
        DIFF_SUMMARY: 'shared-infra-stack:+0~0-0:pass;tenant-template-stack-basic:+0~10-0:pass',
        DIFF_CLASS: 'shared-infra-stack:noop;tenant-template-stack-basic:function-only',
        ...exported,
      },
      ...over,
    });
    function setup(opts: { rec?: string | null; builds?: BuildInfo[]; mainSha?: string; reviews?: unknown[] } = {}) {
      const f = fakeDeps(opts.builds ?? [goodDiff(), prior]);
      if (opts.rec !== null) f.records.set(approveName, opts.rec ?? record());
      f.deps.githubGet = (async (path: string) => {
        if (path.includes('/git/ref/heads/main')) return { object: { sha: opts.mainSha ?? MERGE } };
        if (path.includes(`/compare/${PREV}...`)) return { status: 'ahead', total_commits: 1, commits: [{ sha: MERGE }] };
        if (/\/commits\/[0-9a-f]{40}\/pulls$/.test(path)) {
          return [{ number: 7, merged_at: '2026-11-28T04:30:00Z', base: { ref: 'main' }, head: { sha: HEAD } }];
        }
        if (path.includes('/pulls/7/reviews')) {
          return opts.reviews ?? [{ body: `SAFE-TO-MERGE at head ${HEAD.slice(0, 7)}`, submitted_at: '2026-11-28T04:00:00Z', author_association: 'OWNER' }];
        }
        if (path.includes('/issues/7/comments')) return [];
        throw new Error(`unexpected githubGet path: ${path}`);
      }) as Deps['githubGet'];
      return f;
    }

    it('starts the deploy for an approved, gate-clean, function-only diff and marks it as an agent run', async () => {
      const { deps, started, replies, records } = setup();
      const res = await handleAgentTrigger(ev(runCmd), cfg, deps);
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(records.get(approveName) as string)).toMatchObject({ used: true });
      expect(started).toHaveLength(1);
      expect(started[0].sourceVersion).toBe(MERGE);
      expect(started[0].env).toMatchObject({
        MODE: 'deploy',
        DIFF_BUILD_ID: DIFF_ID,
        ALLOW_IAM_CHANGES: 'false',
        ALLOW_DDB_CHANGES: 'false',
        AGENT_RUN: 'true',
      });
      expect(started[0].env.APPROVAL_EXPIRES_AT).toBe(new Date(NOW + 25 * 60_000).toISOString());
      expect(replies.join('\n')).toContain('inside the owner');
    });

    it.each([
      ['no approval', { rec: null }],
      ['an expired approval', { rec: record({ exp: NOW - 1 }) }],
      ['an already used approval', { rec: record({ used: true }) }],
      ['a malformed record', { rec: 'not json' }],
    ])('refuses with %s', async (_name, opts) => {
      const { deps, started, replies } = setup(opts as Parameters<typeof setup>[0]);
      const res = await handleAgentTrigger(ev(runCmd), cfg, deps);
      expect(res.statusCode).toBe(403);
      expect(started).toHaveLength(0);
      expect(replies[0]).toMatch(/^Not started/);
    });

    it('refuses an approval recorded for another diff build', async () => {
      const { deps, started } = setup({ rec: null });
      const other = approveName.replace('diff-build-1', 'other-build');
      await deps.putRecord(other, record());
      expect((await handleAgentTrigger(ev(runCmd), cfg, deps)).statusCode).toBe(403);
      expect(started).toHaveLength(0);
    });

    it('covers one run only: the second run on the same approval is refused', async () => {
      const { deps, started } = setup();
      expect((await handleAgentTrigger(ev(runCmd), cfg, deps)).statusCode).toBe(202);
      expect((await handleAgentTrigger(ev(runCmd), cfg, deps)).statusCode).toBe(403);
      expect(started).toHaveLength(1);
    });

    it('records an approval only from a signed, fresh, created owner comment, never from an edit or a comment re-read', async () => {
      const body = `/deploy approve ${DIFF_ID} 30`;
      const ok = fakeDeps();
      await handleRequest(signed(commentPayload({}, { body })), cfg, ok.deps);
      expect(JSON.parse(ok.records.get(approveName) as string)).toEqual({ exp: NOW + 30 * 60_000, used: false });

      const edited = fakeDeps();
      expect((await handleRequest(signed(commentPayload({ action: 'edited' }, { body })), cfg, edited.deps)).statusCode).toBe(204);
      const stale = fakeDeps();
      const old = commentPayload({}, { body, created_at: new Date(NOW - 3_600_000).toISOString() });
      expect((await handleRequest(signed(old), cfg, stale.deps)).statusCode).toBe(409);
      const forged = fakeDeps();
      expect((await handleRequest(signed(commentPayload({}, { body }), { secret: 'wrong' }), cfg, forged.deps)).statusCode).toBe(401);
      const stranger = fakeDeps();
      const other = commentPayload({ sender: { login: 'intruder' } }, { body, user: { login: 'intruder' } });
      expect((await handleRequest(signed(other), cfg, stranger.deps)).statusCode).toBe(403);
      for (const f of [edited, stale, forged, stranger]) expect(f.records.size).toBe(0);
    });

    it.each([
      ['an IAM change', goodDiff({}, { DIFF_CLASS: 'shared-infra-stack:other;tenant-template-stack-basic:function-only' }), /changes more than function code/],
      ['a failed gate', goodDiff({}, { DIFF_SUMMARY: 'shared-infra-stack:+0~0-0:pass;tenant-template-stack-basic:+0~10-0:FAIL' }), /gates did not pass/],
      ['an allow flag', goodDiff({ env: { MODE: 'diff', PROFILE: 'prod', STACKS: 'all-basic-ordered', ALLOW_IAM_CHANGES: 'true', ALLOW_DDB_CHANGES: 'false' } }), /allows IAM or DynamoDB/],
      ['a failed diff build', goodDiff({ status: 'FAILED' }), /did not succeed/],
    ])('refuses a diff with %s even with an approval', async (_name, diff, reason) => {
      const { deps, started, replies } = setup({ builds: [diff as BuildInfo, prior] });
      const res = await handleAgentTrigger(ev(runCmd), cfg, deps);
      expect(res.statusCode).toBe(403);
      expect(started).toHaveLength(0);
      expect(replies[0]).toMatch(reason as RegExp);
    });

    it('refuses when main moved on, when the last deploy was RED, and when a commit has no safe verdict', async () => {
      for (const [opts, reason] of [
        [{ mainSha: 'b'.repeat(40) }, /main has moved/],
        [{ builds: [goodDiff(), { ...prior, status: 'FAILED' } as BuildInfo] }, /not GREEN/],
        [{ reviews: [] }, /./],
      ] as const) {
        const { deps, started, replies } = setup(opts as Parameters<typeof setup>[0]);
        const res = await handleAgentTrigger(ev(runCmd), cfg, deps);
        expect(res.statusCode).toBe(403);
        expect(started).toHaveLength(0);
        expect(replies[0]).toMatch(reason);
      }
    });

    it('also refuses a diff build that already has a deploy build', async () => {
      const used = { ...prior, id: 'edforge-deploy-runner:used', startTimeMs: 2000, env: { ...prior.env, DIFF_BUILD_ID: DIFF_ID } } as BuildInfo;
      const { deps, started, replies } = setup({ builds: [goodDiff(), prior, used] });
      expect((await handleAgentTrigger(ev(runCmd), cfg, deps)).statusCode).toBe(403);
      expect(started).toHaveLength(0);
      expect(replies[0]).toMatch(/already deployed/);
    });

    it('never lets the agent approve for itself', async () => {
      const { deps, started } = setup();
      const res = await handleAgentTrigger(ev({ ...good, command: `/deploy approve ${DIFF_ID}` }), cfg, deps);
      expect(res.statusCode).toBe(403);
      expect(started).toHaveLength(0);
    });
  });

  it('starts a read-only inspect for the agent on the small machine', async () => {
    const { deps, started, replies } = fakeDeps();
    const res = await handleAgentTrigger(ev({ ...good, command: '/deploy inspect dlq' }), cfg, deps);
    expect(res.statusCode).toBe(202);
    expect(started[0].env).toMatchObject({ MODE: 'inspect', INSPECT_CHECK: 'dlq', ALLOW_IAM_CHANGES: 'false', ALLOW_DDB_CHANGES: 'false' });
    expect(started[0].computeType).toBe('BUILD_GENERAL1_SMALL');
    expect(replies.join('\n')).toContain('Started **inspect** build');
  });

  describe('duplicate builds', () => {
    const inspect = (over: Partial<BuildInfo>): BuildInfo => ({
      id: 'edforge-deploy-runner:inspect-1', number: 150, status: 'SUCCEEDED', startTimeMs: NOW - 5 * 60_000,
      env: { MODE: 'inspect', INSPECT_CHECK: 'cost' }, ...over,
    });
    const diff = (over: Partial<BuildInfo>, env: Record<string, string> = {}): BuildInfo => ({
      id: 'edforge-deploy-runner:diff-q', number: 151, status: 'IN_PROGRESS',
      phases: [{ phaseType: 'SUBMITTED', phaseStatus: 'SUCCEEDED' }, { phaseType: 'QUEUED' }],
      env: { MODE: 'diff', STACKS: 'tenant-template-stack-basic', GIT_REF: 'main', ALLOW_IAM_CHANGES: 'false', ALLOW_DDB_CHANGES: 'false', ...env },
      ...over,
    });

    it('reuses an inspect of the same check that is running or succeeded in the last 10 minutes', async () => {
      for (const twin of [inspect({}), inspect({ status: 'IN_PROGRESS', startTimeMs: NOW - 60 * 60_000 })]) {
        const { deps, started, replies } = fakeDeps([twin]);
        const res = await handleAgentTrigger(ev({ ...good, command: '/deploy inspect cost' }), cfg, deps);
        expect(res.statusCode).toBe(200);
        expect(started).toHaveLength(0);
        expect(replies.join('\n')).toContain('Not started: inspect build #150');
      }
    });

    it('runs an inspect again for another check, after 10 minutes, or after a failure', async () => {
      for (const other of [
        inspect({ env: { MODE: 'inspect', INSPECT_CHECK: 'logs' } }),
        inspect({ startTimeMs: NOW - 11 * 60_000 }),
        inspect({ status: 'FAILED' }),
      ]) {
        const { deps, started } = fakeDeps([other]);
        expect((await handleAgentTrigger(ev({ ...good, command: '/deploy inspect cost' }), cfg, deps)).statusCode).toBe(202);
        expect(started).toHaveLength(1);
      }
    });

    it('does not queue a second identical diff while one is still queued, and points at it', async () => {
      const { deps, started, replies } = fakeDeps([diff({})]);
      const res = await handleAgentTrigger(ev(good), cfg, deps);
      expect(res.statusCode).toBe(200);
      expect(started).toHaveLength(0);
      expect(replies.join('\n')).toContain('/deploy run tenant-template-stack-basic edforge-deploy-runner:diff-q');
    });

    it('starts a diff of main when the earlier one already started, finished, or differs', async () => {
      for (const other of [
        diff({ phases: [{ phaseType: 'SUBMITTED' }, { phaseType: 'QUEUED' }, { phaseType: 'PROVISIONING' }] }),
        diff({ status: 'SUCCEEDED', phases: [] }),
        diff({}, { STACKS: 'shared-infra-stack' }),
        diff({}, { ALLOW_IAM_CHANGES: 'true' }),
      ]) {
        const { deps, started } = fakeDeps([other]);
        expect((await handleAgentTrigger(ev(good), cfg, deps)).statusCode).toBe(202);
        expect(started).toHaveLength(1);
      }
    });

    it('reuses a running diff of the same pinned commit but never a finished one', async () => {
      const sha = 'e'.repeat(40);
      const body = `/deploy diff tenant-template-stack-basic ${sha}`;
      const running = fakeDeps([diff({ status: 'IN_PROGRESS', phases: [{ phaseType: 'BUILD' }] }, { GIT_REF: sha })]);
      expect((await handleRequest(signed(commentPayload({}, { body })), cfg, running.deps)).statusCode).toBe(200);
      expect(running.started).toHaveLength(0);
      const done = fakeDeps([diff({ status: 'SUCCEEDED', phases: [] }, { GIT_REF: sha })]);
      expect((await handleRequest(signed(commentPayload({}, { body })), cfg, done.deps)).statusCode).toBe(202);
      expect(done.started).toHaveLength(1);
    });
  });

  it('refuses IAM and DynamoDB allow flags and refs other than main', async () => {
    for (const command of [
      '/deploy diff identity main --allow-iam-changes',
      '/deploy diff identity main --allow-ddb-changes',
      '/deploy diff identity some-branch',
    ]) {
      const { deps, started, replies } = fakeDeps();
      const res = await handleAgentTrigger(ev({ ...good, command }), cfg, deps);
      expect(res.statusCode).toBe(403);
      expect(started).toHaveLength(0);
      expect(replies[0]).toMatch(/^Not started/);
    }
  });

  it('refuses a bad requester and non-allowlisted stacks', async () => {
    const { deps, started } = fakeDeps();
    expect((await handleAgentTrigger(ev({ ...good, requester: '' }), cfg, deps)).statusCode).toBe(400);
    expect((await handleAgentTrigger(ev({ ...good, command: '/deploy diff controlplane-stack main' }), cfg, deps)).statusCode).toBe(400);
    expect((await handleAgentTrigger(ev({ ...good, command: 'hello' }), cfg, deps)).statusCode).toBe(400);
    expect(started).toHaveLength(0);
  });
});
