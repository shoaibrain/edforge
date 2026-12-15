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
  const started: Array<{ sourceVersion: string; env: Record<string, string> }> = [];
  const replies: string[] = [];
  let replyFails = false;
  const deps: Deps = {
    getParameter: async (name) => (name === cfg.secretParam ? SECRET : 'gh-token'),
    getSwitch: async () => '',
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
  return { deps, started, replies, failReplies: () => (replyFails = true) };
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

describe('handleAgentTrigger', () => {
  const ev = (agentTrigger: Record<string, string>) => ({ agentTrigger });
  const good = {
    requester: 'deploy thread',
    approval: 'owner said: yes, deploy release 5',
    command: '/deploy diff tenant-template-stack-basic main',
  };

  it('recognises only the agent payload', () => {
    expect(isAgentTriggerEvent(ev(good))).toBe(true);
    expect(isAgentTriggerEvent({ body: '{}' })).toBe(false);
  });

  it('starts a diff, posting the approval quote first', async () => {
    const { deps, started, replies } = fakeDeps();
    const res = await handleAgentTrigger(ev(good), cfg, deps);
    expect(res.statusCode).toBe(202);
    expect(started).toHaveLength(1);
    expect(started[0].env).toMatchObject({ MODE: 'diff', STACKS: 'tenant-template-stack-basic', GIT_REF: 'main', ALLOW_IAM_CHANGES: 'false' });
    expect(started[0].env.TRIGGER_DELIVERY_ID).toMatch(/^agent-/);
    expect(replies[0]).toContain('Agent trigger by deploy thread');
    expect(replies[0]).toContain('owner said: yes, deploy release 5');
    expect(replies[1]).toContain('Started **diff** build');
  });

  it('runs a succeeded diff build for the same stacks', async () => {
    const { deps, started } = fakeDeps([diffBuild({}, { STACKS: 'tenant-template-stack-basic' })]);
    const res = await handleAgentTrigger(
      ev({ ...good, command: '/deploy run tenant-template-stack-basic edforge-deploy-runner:diff-build' }),
      cfg,
      deps,
    );
    expect(res.statusCode).toBe(202);
    expect(started[0].env).toMatchObject({ MODE: 'deploy', DIFF_BUILD_ID: 'edforge-deploy-runner:diff-build' });
    expect(started[0].sourceVersion).toBe(SHA);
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

  it('refuses a missing approval quote, a bad requester and non-allowlisted stacks', async () => {
    const { deps, started } = fakeDeps();
    expect((await handleAgentTrigger(ev({ ...good, approval: 'ok' }), cfg, deps)).statusCode).toBe(400);
    expect((await handleAgentTrigger(ev({ ...good, requester: '' }), cfg, deps)).statusCode).toBe(400);
    expect((await handleAgentTrigger(ev({ ...good, command: '/deploy diff controlplane-stack main' }), cfg, deps)).statusCode).toBe(400);
    expect((await handleAgentTrigger(ev({ ...good, command: 'hello' }), cfg, deps)).statusCode).toBe(400);
    expect(started).toHaveLength(0);
  });
});
