import { type BuildInfo, type Config, type Deps } from './core';
import { catchUp, chainAfterBuild, changesNothingDeployable, handlePullRequest, parseDiffClass, verdictFor } from './auto';

const MERGE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'c0ffee' + '0'.repeat(34);
const MAIN_OTHER_SHA = 'b'.repeat(40);
const PREV_SHA = 'd'.repeat(40);
const EARLIER_SHA = 'e'.repeat(40);
const SAFE_REVIEW = { body: `SAFE-TO-MERGE at head ${HEAD_SHA.slice(0, 7)}`, submitted_at: '2026-11-28T04:00:00Z', author_association: 'OWNER' };
const PRIOR_GREEN = {
  id: 'edforge-deploy-runner:green-0',
  number: 1,
  projectName: 'edforge-deploy-runner',
  status: 'SUCCEEDED',
  resolvedSourceVersion: PREV_SHA,
  startTimeMs: 0,
  env: { MODE: 'deploy', PROFILE: 'prod', STACKS: 'all-basic-ordered' },
};
const DIFF_BUILD_ID = 'edforge-deploy-runner:diff-build-1';
const DEPLOY_BUILD_ID = 'edforge-deploy-runner:deploy-build-1';
const RETEST_BUILD_ID = 'edforge-deploy-runner:retest-build-1';

const cfg: Config = {
  projectName: 'edforge-deploy-runner',
  profile: 'prod',
  repository: 'example-owner/example-repo',
  allowedLogin: 'example-owner',
  controlIssue: 42,
  secretParam: '/edforge/prod/runner/webhook-secret',
  tokenParam: '/edforge/prod/runner/github-token',
  maxCommentAgeSeconds: 300,
  switchParam: '/edforge/prod/runner/auto-deploy',
};

interface FakeDepsOptions {
  builds?: BuildInfo[];
  switchValue?: string;
  reviews?: Array<{ body?: string; submitted_at?: string; author_association?: string }>;
  comments?: Array<{ body?: string; created_at?: string; updated_at?: string; author_association?: string }>;
  mainSha?: string;
  noPriorGreen?: boolean;
  prFiles?: Array<{ filename?: string }>;
  commits?: string[];
  pullsFor?: Record<string, Array<{ number?: number; merged_at?: string | null; base?: { ref?: string }; head?: { sha?: string } }>>;
}

function fakeDeps(opts: FakeDepsOptions = {}) {
  const builds = [...(opts.builds ?? []), ...(opts.noPriorGreen ? [] : [PRIOR_GREEN])];
  const commits = opts.commits ?? [MERGE_SHA];
  const pullsFor = opts.pullsFor ?? {};
  const switchValue = opts.switchValue ?? 'on';
  const reviews = opts.reviews ?? [SAFE_REVIEW];
  const comments = opts.comments ?? [];
  const mainSha = opts.mainSha ?? MERGE_SHA;
  const started: Array<{ sourceVersion: string; env: Record<string, string> }> = [];
  const replies: string[] = [];
  const logs: string[] = [];
  const deps: Deps = {
    getParameter: async (name) => (name === cfg.secretParam ? 'secret' : 'gh-token'),
    startBuild: async (input) => {
      started.push(input);
      return { id: 'edforge-deploy-runner:new-build', number: 9, env: input.env };
    },
    getBuilds: async (ids) => builds.filter((b) => ids.includes(b.id)),
    recentBuildIds: async () => builds.map((b) => b.id),
    postComment: async (_issue, body) => {
      replies.push(body);
    },
    now: () => Date.parse('2026-11-28T05:00:00Z'),
    log: (message) => {
      logs.push(message);
    },
    putRecord: async () => undefined,
    getSwitch: async () => switchValue,
    githubGet: async <T>(path: string): Promise<T> => {
      if (path.includes('/pulls/7/files')) return (opts.prFiles ?? [{ filename: 'server/application/microservices/finance/src/x.ts' }]) as unknown as T;
      if (path.includes('/pulls/7/reviews')) return reviews as unknown as T;
      if (path.includes('/issues/7/comments')) return comments as unknown as T;
      if (path.includes('/git/ref/heads/main')) return { object: { sha: mainSha } } as unknown as T;
      if (path.includes(`/compare/${PREV_SHA}...`)) {
        return { status: 'ahead', total_commits: commits.length, commits: commits.map((sha) => ({ sha })) } as unknown as T;
      }
      const pulls = /\/commits\/([0-9a-f]{40})\/pulls$/.exec(path);
      if (pulls) {
        return (pullsFor[pulls[1]] ?? [{ number: 7, merged_at: '2026-11-28T04:30:00Z', base: { ref: 'main' }, head: { sha: HEAD_SHA } }]) as unknown as T;
      }
      if (path.includes('/pulls/8/reviews') || path.includes('/issues/8/comments')) return [] as unknown as T;
      throw new Error(`unexpected githubGet path: ${path}`);
    },
  };
  return { deps, started, replies, logs };
}

function prPayload(over: {
  action?: string;
  merged?: boolean;
  baseRef?: string;
  mergeSha?: string;
  headSha?: string;
  mergedBy?: string;
  repository?: string;
  sender?: string;
} = {}) {
  return {
    action: over.action ?? 'closed',
    repository: { full_name: over.repository ?? cfg.repository },
    sender: { login: over.sender ?? cfg.allowedLogin },
    pull_request: {
      number: 7,
      merged: over.merged ?? true,
      merge_commit_sha: over.mergeSha ?? MERGE_SHA,
      base: { ref: over.baseRef ?? 'main' },
      head: { sha: over.headSha ?? HEAD_SHA },
      merged_by: { login: over.mergedBy ?? cfg.allowedLogin },
    },
  };
}

const baseDiffBuild = (
  over: Partial<BuildInfo> = {},
  env: Record<string, string> = {},
  exportedEnv: Record<string, string> = {},
): BuildInfo => ({
  id: DIFF_BUILD_ID,
  number: 11,
  status: 'SUCCEEDED',
  resolvedSourceVersion: MERGE_SHA,
  startTimeMs: 1000,
  env: {
    MODE: 'diff',
    STACKS: 'all-basic-ordered',
    AUTO_CHAIN: 'true',
    TRIGGER_PR: '7',
    TRIGGER_HEAD: HEAD_SHA,
    ALLOW_IAM_CHANGES: 'false',
    ALLOW_DDB_CHANGES: 'false',
    ...env,
  },
  exportedEnv: {
    DIFF_SUMMARY: 'shared-infra-stack:+0~0-0:pass;tenant-template-stack-basic:+0~10-0:pass',
    DIFF_CLASS: 'shared-infra-stack:noop;tenant-template-stack-basic:function-only',
    ...exportedEnv,
  },
  ...over,
});

const baseDeployBuild = (
  over: Partial<BuildInfo> = {},
  env: Record<string, string> = {},
  exportedEnv: Record<string, string> = {},
): BuildInfo => ({
  id: DEPLOY_BUILD_ID,
  number: 12,
  status: 'SUCCEEDED',
  resolvedSourceVersion: MERGE_SHA,
  startTimeMs: 2000,
  env: {
    MODE: 'deploy',
    STACKS: 'all-basic-ordered',
    AUTO_CHAIN: 'true',
    DIFF_BUILD_ID,
    ...env,
  },
  exportedEnv: {
    DEPLOY_RECEIPT: 'health=ok;smoke=7/7;verdict=GREEN',
    ...exportedEnv,
  },
  ...over,
});

describe('verdictFor', () => {
  it('ignores a CI failure report comment even from the owner login', () => {
    const items = [
      { body: `<!-- ci-gate-failures -->\nsafe to merge at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'OWNER' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('none');
  });

  it('returns safe for a verdict naming the 7-char prefix of head', () => {
    const items = [
      { body: `safe to merge at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'OWNER' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('safe');
  });

  it('returns none when the verdict names another sha', () => {
    const items = [
      { body: `safe to merge at ${'d'.repeat(7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'OWNER' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('none');
  });

  it('newest verdict wins: not-safe after safe', () => {
    const items = [
      { body: `safe to merge at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'OWNER' },
      { body: `NOT SAFE at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:01:00Z', authorAssociation: 'OWNER' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('not-safe');
  });

  it('newest verdict wins: safe after not-safe', () => {
    const items = [
      { body: `NOT SAFE at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'OWNER' },
      { body: `safe to merge at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:01:00Z', authorAssociation: 'OWNER' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('safe');
  });

  it('ignores verdicts from NONE and CONTRIBUTOR associations', () => {
    const items = [
      { body: `safe to merge at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'NONE' },
      { body: `safe to merge at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'CONTRIBUTOR' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('none');
  });

  it('treats changes requested as not-safe', () => {
    const items = [
      { body: `changes requested at ${HEAD_SHA.slice(0, 7)}`, at: '2026-11-28T05:00:00Z', authorAssociation: 'OWNER' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('not-safe');
  });

  it('accepts a backticked sha', () => {
    const items = [
      { body: `safe to merge at \`${HEAD_SHA.slice(0, 7)}\``, at: '2026-11-28T05:00:00Z', authorAssociation: 'OWNER' },
    ];
    expect(verdictFor(items, HEAD_SHA)).toBe('safe');
  });
});

describe('parseDiffClass', () => {
  it('parses pairs', () => {
    const m = parseDiffClass('a:noop;b:function-only');
    expect(m.get('a')).toBe('noop');
    expect(m.get('b')).toBe('function-only');
    expect(m.size).toBe(2);
  });

  it('drops malformed tokens', () => {
    const m = parseDiffClass('a:noop;garbage;b:weird;c:other;');
    expect(m.get('a')).toBe('noop');
    expect(m.has('garbage')).toBe(false);
    expect(m.has('b')).toBe(false);
    expect(m.get('c')).toBe('other');
    expect(m.size).toBe(2);
  });
});

describe('shared-types publish trigger', () => {
  it('starts a publish build when the merged PR changes the shared-types manifest, even with the switch off', async () => {
    const { deps, started, replies } = fakeDeps({
      switchValue: '',
      prFiles: [{ filename: 'packages/shared-types/package.json' }, { filename: 'server/package.json' }],
    });
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(res.statusCode).toBe(204);
    expect(started).toHaveLength(1);
    expect(started[0].sourceVersion).toBe(MERGE_SHA);
    expect(started[0].env).toMatchObject({ MODE: 'publish', PROFILE: 'prod', TRIGGER_PR: '7', TRIGGER_DELIVERY_ID: 'abcdef01-2345' });
    expect(replies).toHaveLength(0);
  });

  it('also starts a publish build when only the pdf-renderer manifest changes', async () => {
    const { deps, started } = fakeDeps({ switchValue: '', prFiles: [{ filename: 'packages/pdf-renderer/package.json' }] });
    await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(started).toHaveLength(1);
    expect(started[0].env.MODE).toBe('publish');
  });

  it('starts nothing for a PR that leaves the manifest alone', async () => {
    const { deps, started } = fakeDeps({ switchValue: '', prFiles: [{ filename: 'packages/shared-types/src/index.ts' }] });
    await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(started).toHaveLength(0);
  });

  it('does not start a second publish for the same delivery', async () => {
    const dup: BuildInfo = { id: 'edforge-deploy-runner:pub-1', env: { MODE: 'publish', TRIGGER_DELIVERY_ID: 'abcdef01-2345' } } as BuildInfo;
    const { deps, started } = fakeDeps({ switchValue: '', builds: [dup], prFiles: [{ filename: 'packages/shared-types/package.json' }] });
    await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(started).toHaveLength(0);
  });

  it('tells the PR when the publish build cannot start', async () => {
    const { deps, replies } = fakeDeps({ switchValue: '', prFiles: [{ filename: 'packages/shared-types/package.json' }] });
    const busy = { ...deps, startBuild: async () => { throw Object.assign(new Error('x'), { name: 'AccountLimitExceededException' }); } };
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, busy);
    expect(res.statusCode).toBe(204);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain('not** published');
    expect(replies[0]).toContain('still running');
  });

  it('stays silent when an unrelated PR hits an error', async () => {
    const { deps, replies } = fakeDeps({ switchValue: '', prFiles: [{ filename: 'server/package.json' }] });
    const broken = { ...deps, getBuilds: async () => { throw new Error('boom'); } };
    await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, broken);
    expect(replies).toHaveLength(0);
  });

  it('never chains anything after a publish build', async () => {
    const { deps, started } = fakeDeps();
    const build = { id: 'edforge-deploy-runner:pub-2', env: { MODE: 'publish' } } as BuildInfo;
    expect(await chainAfterBuild(build, build.id, 'SUCCEEDED', 'publish', cfg, deps, 't')).toBeUndefined();
    expect(started).toHaveLength(0);
  });
});

describe('handlePullRequest', () => {
  it('returns 204 and does not build when switch is off', async () => {
    const { deps, started, replies } = fakeDeps({ switchValue: '' });
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(res.statusCode).toBe(204);
    expect(started.length).toBe(0);
    expect(replies.length).toBe(0);
  });

  it('returns 204 when PR is not merged', async () => {
    const { deps, started } = fakeDeps();
    const res = await handlePullRequest(JSON.stringify(prPayload({ merged: false })), 'abcdef01-2345', cfg, deps);
    expect(res.statusCode).toBe(204);
    expect(started.length).toBe(0);
  });

  it('returns 204 when base is not main', async () => {
    const { deps, started } = fakeDeps();
    const res = await handlePullRequest(JSON.stringify(prPayload({ baseRef: 'dev' })), 'abcdef01-2345', cfg, deps);
    expect(res.statusCode).toBe(204);
    expect(started.length).toBe(0);
  });

  it('returns 204 when merged_by is another login', async () => {
    const { deps, started } = fakeDeps();
    const res = await handlePullRequest(
      JSON.stringify(prPayload({ mergedBy: 'someone-else' })),
      'abcdef01-2345',
      cfg,
      deps,
    );
    expect(res.statusCode).toBe(204);
    expect(started.length).toBe(0);
  });

  it('returns 200, no build, and comments on control issue when no verdict', async () => {
    const { deps, started, replies } = fakeDeps({ reviews: [], comments: [] });
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(res.statusCode).toBe(200);
    expect(started.length).toBe(0);
    expect(replies.length).toBe(1);
    expect(replies[0]).toContain('Not auto-deployed');
  });

  it('starts the diff build with the expected env when safe', async () => {
    const { deps, started } = fakeDeps({
      reviews: [
        { body: `safe to merge at ${HEAD_SHA.slice(0, 7)}`, submitted_at: '2026-11-28T05:00:00Z', author_association: 'OWNER' },
      ],
    });
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(res.statusCode).toBe(202);
    expect(started.length).toBe(1);
    expect(started[0].sourceVersion).toBe(MERGE_SHA);
    expect(started[0].env.MODE).toBe('diff');
    expect(started[0].env.STACKS).toBe('all-basic-ordered');
    expect(started[0].env.AUTO_CHAIN).toBe('true');
    expect(started[0].env.TRIGGER_PR).toBe('7');
    expect(started[0].env.ALLOW_IAM_CHANGES).toBe('false');
  });

  it('answers 200, starts nothing and says why on #1585 when the GitHub read is refused', async () => {
    const { deps, started, replies, logs } = fakeDeps();
    const failing: Deps = {
      ...deps,
      githubGet: async () => {
        throw new Error('GitHub read failed with 403');
      },
    };
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'delivery-1', cfg, failing);
    expect(res.statusCode).toBe(200);
    expect(started).toHaveLength(0);
    expect(replies[0]).toContain('auto-deploy could not start');
    expect(replies[0]).toContain('HTTP 403');
    expect(replies[0]).toContain('Pull requests: read');
    expect(logs.join('\n')).toContain('GitHub read 403');
  });

  it('tells the owner a build is still running when CodeBuild is at its one-build limit', async () => {
    const { deps, started, replies } = fakeDeps();
    const failing: Deps = {
      ...deps,
      startBuild: async () => {
        throw Object.assign(new Error('Cannot have more than 0 builds in queue for the account'), { name: 'AccountLimitExceededException' });
      },
    };
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'delivery-3', cfg, failing);
    expect(res.statusCode).toBe(200);
    expect(started).toHaveLength(0);
    expect(replies[0]).toContain('another runner build is still running');
    expect(replies[0]).toContain('/deploy diff all-basic-ordered main');
  });

  it('says only the error name for an unexpected failure', async () => {
    const { deps, started, replies } = fakeDeps();
    const failing: Deps = {
      ...deps,
      startBuild: async () => {
        throw Object.assign(new Error('arn:aws:codebuild:secret-detail'), { name: 'ResourceNotFoundException' });
      },
    };
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'delivery-2', cfg, failing);
    expect(res.statusCode).toBe(200);
    expect(started).toHaveLength(0);
    expect(replies[0]).toContain('ResourceNotFoundException');
    expect(replies[0]).not.toContain('arn:aws');
  });

  it('returns duplicate and does not build when delivery id is on a recent build', async () => {
    const recent = baseDiffBuild({}, { TRIGGER_DELIVERY_ID: 'abcdef01-2345' });
    const { deps, started } = fakeDeps({
      builds: [recent],
      reviews: [
        { body: `safe to merge at ${HEAD_SHA.slice(0, 7)}`, submitted_at: '2026-11-28T05:00:00Z', author_association: 'OWNER' },
      ],
    });
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(res.body).toBe('duplicate');
    expect(started.length).toBe(0);
  });
});

describe('chainAfterBuild diff mode', () => {
  it('starts the deploy build with DIFF_BUILD_ID and returns Auto-deploy started', async () => {
    const build = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA, switchValue: 'on' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(1);
    expect(started[0].env.MODE).toBe('deploy');
    expect(started[0].env.DIFF_BUILD_ID).toBe(build.id);
    expect(note).toContain('Auto-deploy started');
  });

  it('blocks when DIFF_CLASS has other for shared-infra-stack', async () => {
    const build = baseDiffBuild({}, {}, {
      DIFF_CLASS: 'shared-infra-stack:other;tenant-template-stack-basic:function-only',
    });
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Not auto-deployed');
    expect(note).toContain('changes more than function code');
  });

  it('blocks when a gate is fail', async () => {
    const build = baseDiffBuild({}, {}, {
      DIFF_SUMMARY: 'shared-infra-stack:+0~0-0:pass;tenant-template-stack-basic:+0~10-0:fail',
    });
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Not auto-deployed');
    expect(note).toContain('gates did not pass');
  });

  it('blocks when main sha differs', async () => {
    const build = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MAIN_OTHER_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Not auto-deployed');
    expect(note).toContain('main has moved');
  });

  it('blocks when ALLOW_IAM_CHANGES is true', async () => {
    const build = baseDiffBuild({}, { ALLOW_IAM_CHANGES: 'true' });
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Not auto-deployed');
    expect(note).toContain('allows IAM');
  });

  it('blocks when another deploy build is IN_PROGRESS', async () => {
    const build = baseDiffBuild();
    const running = baseDeployBuild({ id: 'edforge-deploy-runner:other', status: 'IN_PROGRESS', startTimeMs: 3000 }, { DIFF_BUILD_ID: 'other-diff' });
    const { deps, started } = fakeDeps({ builds: [build, running], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Not auto-deployed');
    expect(note).toContain('another deploy build is running');
  });

  it('blocks when the newest finished deploy build FAILED', async () => {
    const build = baseDiffBuild();
    const older = baseDeployBuild({ id: 'edforge-deploy-runner:older', status: 'SUCCEEDED', startTimeMs: 1000 }, { DIFF_BUILD_ID: 'older-diff' });
    const newer = baseDeployBuild({ id: 'edforge-deploy-runner:newer', status: 'FAILED', startTimeMs: 5000 }, { DIFF_BUILD_ID: 'newer-diff' });
    const { deps, started } = fakeDeps({ builds: [build, older, newer], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Not auto-deployed');
    expect(note).toContain('was not GREEN');
  });

  it('blocks when all stacks are noop (nothing to deploy)', async () => {
    const build = baseDiffBuild({}, {}, {
      DIFF_CLASS: 'shared-infra-stack:noop;tenant-template-stack-basic:noop',
    });
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Not auto-deployed');
    expect(note).toContain('nothing changed');
  });

  it('contains switched off and does not build when switch is retest', async () => {
    const build = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA, switchValue: 'retest' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('switched off');
  });

  it('contains switched off and does not build when switch is off', async () => {
    const build = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA, switchValue: 'off' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('switched off');
  });

  it('returns undefined and does not build when AUTO_CHAIN is not true', async () => {
    const build = baseDiffBuild({}, { AUTO_CHAIN: '' });
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(note).toBeUndefined();
    expect(started.length).toBe(0);
  });

  it('does not start a new deploy build when one with the same DIFF_BUILD_ID exists', async () => {
    const build = baseDiffBuild();
    const prior = baseDeployBuild({ id: 'edforge-deploy-runner:prior-deploy', status: 'SUCCEEDED', startTimeMs: 3000 }, { DIFF_BUILD_ID: build.id });
    const { deps, started } = fakeDeps({ builds: [build, prior], mainSha: MERGE_SHA });
    await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
  });
});

describe('chainAfterBuild deploy mode', () => {
  it('starts a retest build when switch is retest and receipt is GREEN', async () => {
    const build = baseDeployBuild();
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA, switchValue: 'retest' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'deploy', cfg, deps, 'gh-token');
    expect(started.length).toBe(1);
    expect(started[0].env.MODE).toBe('retest');
    expect(started[0].env.RETEST_OF).toBe(build.id);
    expect(note).toContain('Retest started');
  });

  it('starts a retest build when switch is on and receipt is GREEN', async () => {
    const build = baseDeployBuild();
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA, switchValue: 'on' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'deploy', cfg, deps, 'gh-token');
    expect(started.length).toBe(1);
    expect(started[0].env.MODE).toBe('retest');
    expect(started[0].env.RETEST_OF).toBe(build.id);
    expect(note).toContain('Retest started');
  });

  it('returns undefined and does not build when switch is off', async () => {
    const build = baseDeployBuild();
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA, switchValue: 'off' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'deploy', cfg, deps, 'gh-token');
    expect(note).toBeUndefined();
    expect(started.length).toBe(0);
  });

  it('does not build and mentions paused when receipt is RED and AUTO_CHAIN true', async () => {
    const build = baseDeployBuild({}, {}, { DEPLOY_RECEIPT: 'health=ok;smoke=0/7;verdict=RED' });
    const { deps, started } = fakeDeps({ builds: [build], mainSha: MERGE_SHA, switchValue: 'on' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'deploy', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('paused');
  });

  it('does not start a new retest build when one already exists with RETEST_OF', async () => {
    const build = baseDeployBuild();
    const priorRetest = {
      id: RETEST_BUILD_ID,
      number: 13,
      status: 'SUCCEEDED',
      resolvedSourceVersion: MERGE_SHA,
      startTimeMs: 4000,
      env: { MODE: 'retest', RETEST_OF: build.id },
    } as BuildInfo;
    const { deps, started } = fakeDeps({ builds: [build, priorRetest], mainSha: MERGE_SHA, switchValue: 'retest' });
    await chainAfterBuild(build, build.id, 'SUCCEEDED', 'deploy', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
  });
});

describe('verdict wording and every commit since the last GREEN deploy', () => {
  it("accepts Neon's SAFE-TO-MERGE at head <sha> and NOT-SAFE at head <sha>", () => {
    const at = (body: string, t: string) => ({ body, at: t, authorAssociation: 'OWNER' });
    expect(verdictFor([at(`SAFE-TO-MERGE at head ${HEAD_SHA.slice(0, 7)}`, '2026-11-28T01:00:00Z')], HEAD_SHA)).toBe('safe');
    expect(
      verdictFor(
        [at(`SAFE-TO-MERGE at head ${HEAD_SHA.slice(0, 7)}`, '2026-11-28T01:00:00Z'), at(`NOT-SAFE at head \`${HEAD_SHA}\``, '2026-11-28T02:00:00Z')],
        HEAD_SHA,
      ),
    ).toBe('not-safe');
    expect(verdictFor([at(`Changes-Requested at ${HEAD_SHA.slice(0, 9)}`, '2026-11-28T01:00:00Z')], HEAD_SHA)).toBe('not-safe');
  });

  it('deploys when every commit since the last GREEN deploy belongs to the reviewed PR', async () => {
    const build = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [build], commits: [EARLIER_SHA, MERGE_SHA] });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started).toHaveLength(1);
    expect(note).toContain('Auto-deploy started');
  });

  it('refuses when an earlier undeployed commit came from a PR with no safe verdict', async () => {
    const build = baseDiffBuild();
    const unreviewed = [{ number: 8, merged_at: '2026-11-28T03:00:00Z', base: { ref: 'main' }, head: { sha: 'f'.repeat(40) } }];
    const { deps, started } = fakeDeps({ builds: [build], commits: [EARLIER_SHA, MERGE_SHA], pullsFor: { [EARLIER_SHA]: unreviewed } });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started).toHaveLength(0);
    expect(note).toContain(`commit \`${EARLIER_SHA.slice(0, 12)}\` since the last GREEN deploy has no merged PR with a safe verdict`);
  });

  it('refuses when an earlier undeployed commit was pushed without a PR', async () => {
    const build = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [build], commits: [EARLIER_SHA, MERGE_SHA], pullsFor: { [EARLIER_SHA]: [] } });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started).toHaveLength(0);
    expect(note).toContain('has no merged PR with a safe verdict');
  });

  it('refuses when no earlier deploy build is on record to compare against', async () => {
    const build = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [build], noPriorGreen: true });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started).toHaveLength(0);
    expect(note).toContain('no deploy build in the last');
  });

  it('refuses when too many commits are undeployed', async () => {
    const build = baseDiffBuild();
    const many = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(40, '0'));
    const { deps, started } = fakeDeps({ builds: [build], commits: many });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started).toHaveLength(0);
    expect(note).toContain('51 commits since the last GREEN deploy');
  });
});

describe('catchUp after a GREEN retest', () => {
  const MAIN_AHEAD = 'f'.repeat(40);
  const retestBuild = (over: Partial<BuildInfo> = {}): BuildInfo => ({
    id: RETEST_BUILD_ID,
    number: 12,
    projectName: 'edforge-deploy-runner',
    status: 'SUCCEEDED',
    resolvedSourceVersion: PREV_SHA,
    startTimeMs: 5,
    env: { MODE: 'retest', PROFILE: 'prod', STACKS: 'all-basic-ordered' },
    exportedEnv: { RETEST_RECEIPT: 'smoke=7/7;roles=149/149;verdict=GREEN' },
    ...over,
  });
  const pullsOk = { [MAIN_AHEAD]: [{ number: 7, merged_at: '2026-11-28T04:30:00Z', base: { ref: 'main' }, head: { sha: HEAD_SHA } }] };

  it('starts the auto diff for main when it is ahead and every commit has a safe verdict', async () => {
    const { deps, started, logs } = fakeDeps({ mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: pullsOk });
    const note = await chainAfterBuild(retestBuild(), RETEST_BUILD_ID, 'SUCCEEDED', 'retest', cfg, deps, 'tok');
    expect(note).toContain('Catch-up');
    expect(started).toHaveLength(1);
    expect(started[0].env).toMatchObject({ MODE: 'diff', GIT_REF: MAIN_AHEAD, AUTO_CHAIN: 'true', ALLOW_IAM_CHANGES: 'false' });
    expect(started[0].sourceVersion).toBe(MAIN_AHEAD);
    expect(logs.join('\n')).toContain('catch-up');
  });

  it('does nothing when the switch is not on, the retest is RED, or main equals the last deploy', async () => {
    const off = fakeDeps({ switchValue: 'retest', mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: pullsOk });
    expect(await chainAfterBuild(retestBuild(), RETEST_BUILD_ID, 'SUCCEEDED', 'retest', cfg, off.deps, 'tok')).toBeUndefined();
    const red = fakeDeps({ mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: pullsOk });
    expect(
      await chainAfterBuild(retestBuild({ exportedEnv: { RETEST_RECEIPT: 'smoke=7/7;roles=1/2;verdict=RED' } }), RETEST_BUILD_ID, 'SUCCEEDED', 'retest', cfg, red.deps, 'tok'),
    ).toBeUndefined();
    const same = fakeDeps({ mainSha: PREV_SHA });
    expect(await catchUp(cfg, same.deps, 'tok')).toBeUndefined();
    expect(off.started.length + red.started.length + same.started.length).toBe(0);
  });

  it('does nothing while another build runs, or when a diff for that commit already started', async () => {
    const running = fakeDeps({
      mainSha: MAIN_AHEAD,
      commits: [MAIN_AHEAD],
      pullsFor: pullsOk,
      builds: [{ ...PRIOR_GREEN, id: 'edforge-deploy-runner:busy', number: 3, status: 'IN_PROGRESS', env: { MODE: 'diff', PROFILE: 'prod' }, startTimeMs: 9 }],
    });
    expect(await catchUp(cfg, running.deps, 'tok')).toBeUndefined();
    const dup = fakeDeps({
      mainSha: MAIN_AHEAD,
      commits: [MAIN_AHEAD],
      pullsFor: pullsOk,
      builds: [{ ...PRIOR_GREEN, id: 'edforge-deploy-runner:prev-diff', number: 3, status: 'SUCCEEDED', env: { MODE: 'diff', PROFILE: 'prod', AUTO_CHAIN: 'true', GIT_REF: MAIN_AHEAD }, startTimeMs: 0 }],
    });
    expect(await catchUp(cfg, dup.deps, 'tok')).toBeUndefined();
    expect(running.started.length + dup.started.length).toBe(0);
  });

  it('explains instead of deploying when a commit since the last deploy has no safe verdict', async () => {
    const { deps, started } = fakeDeps({ mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: { [MAIN_AHEAD]: [] } });
    const note = await catchUp(cfg, deps, 'tok');
    expect(note).toContain('not auto-deployed');
    expect(note).toContain('/deploy diff all-basic-ordered main');
    expect(started).toHaveLength(0);
  });

  const analyticsDeploy: BuildInfo = {
    ...PRIOR_GREEN,
    id: 'edforge-deploy-runner:analytics-deploy',
    number: 5,
    resolvedSourceVersion: EARLIER_SHA,
    startTimeMs: 9,
    env: { MODE: 'deploy', PROFILE: 'prod', STACKS: 'analytics-stack' },
  };

  it('compares against the last GREEN deploy of the auto stacks, not a newer analytics-only deploy', async () => {
    // fakeDeps only answers a compare from PREV_SHA; a compare from EARLIER_SHA would throw.
    const { deps, started } = fakeDeps({ mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: pullsOk, builds: [analyticsDeploy] });
    const note = await catchUp(cfg, deps, 'tok');
    expect(note).toContain('Catch-up');
    expect(started).toHaveLength(1);
  });

  it('has no baseline when only a deploy of other stacks exists', async () => {
    const { deps, started } = fakeDeps({ mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: pullsOk, builds: [analyticsDeploy], noPriorGreen: true });
    expect(await catchUp(cfg, deps, 'tok')).toBeUndefined();
    expect(started).toHaveLength(0);
  });

  it('uses each stack\'s own last GREEN deploy and checks from the oldest of them', async () => {
    const sharedOld: BuildInfo = { ...PRIOR_GREEN, id: 'edforge-deploy-runner:shared-old', number: 2, resolvedSourceVersion: PREV_SHA, startTimeMs: 1, env: { MODE: 'deploy', PROFILE: 'prod', STACKS: 'shared-infra-stack' } };
    const tenantNew: BuildInfo = { ...PRIOR_GREEN, id: 'edforge-deploy-runner:tenant-new', number: 6, resolvedSourceVersion: EARLIER_SHA, startTimeMs: 7, env: { MODE: 'deploy', PROFILE: 'prod', STACKS: 'tenant-template-stack-basic' } };
    // The compare fake only answers from PREV_SHA (the shared-infra baseline); EARLIER_SHA would throw.
    const { deps, started } = fakeDeps({ mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: pullsOk, builds: [sharedOld, tenantNew], noPriorGreen: true });
    expect(await catchUp(cfg, deps, 'tok')).toContain('Catch-up');
    expect(started).toHaveLength(1);
  });

  it('has no baseline when one of the auto stacks has no GREEN deploy', async () => {
    const tenantOnly: BuildInfo = { ...PRIOR_GREEN, id: 'edforge-deploy-runner:tenant-only', number: 6, startTimeMs: 7, env: { MODE: 'deploy', PROFILE: 'prod', STACKS: 'tenant-template-stack-basic' } };
    const { deps, started } = fakeDeps({ mainSha: MAIN_AHEAD, commits: [MAIN_AHEAD], pullsFor: pullsOk, builds: [tenantOnly], noPriorGreen: true });
    expect(await catchUp(cfg, deps, 'tok')).toBeUndefined();
    expect(started).toHaveLength(0);
  });
});

describe('changesNothingDeployable', () => {
  it('is true for docs, tests and repo metadata only', () => {
    expect(changesNothingDeployable([{ filename: 'docs/deploys/INDEX.md' }, { filename: 'server/application/a/b.spec.ts' }, { filename: '.github/x.yml' }])).toBe(true);
  });
  it('is false when any file can ship', () => {
    expect(changesNothingDeployable([{ filename: 'docs/a.md' }, { filename: 'server/lib/x.ts' }])).toBe(false);
  });
  it('is false for empty, unknown or paged lists', () => {
    expect(changesNothingDeployable([])).toBe(false);
    expect(changesNothingDeployable(undefined)).toBe(false);
    expect(changesNothingDeployable(Array.from({ length: 100 }, () => ({ filename: 'a.md' })))).toBe(false);
  });
});

describe('runner cost guards', () => {
  it('starts no diff build for a docs-only merge and says so', async () => {
    const { deps, started, replies } = fakeDeps({ prFiles: [{ filename: 'docs/deploys/INDEX.md' }] });
    const res = await handlePullRequest(JSON.stringify(prPayload()), 'abcdef01-2345', cfg, deps);
    expect(res.body).toBe('nothing to deploy');
    expect(started.length).toBe(0);
    expect(replies[0]).toContain('no diff build');
  });

  it('skips a retest when another retest started within the hour', async () => {
    const build = baseDeployBuild();
    const other = { id: 'edforge-deploy-runner:r0', number: 12, status: 'IN_PROGRESS', startTimeMs: Date.parse('2026-11-28T04:30:00Z'), env: { MODE: 'retest', RETEST_OF: 'x' } } as BuildInfo;
    const { deps, started } = fakeDeps({ builds: [build, other], mainSha: MERGE_SHA, switchValue: 'on' });
    const note = await chainAfterBuild(build, build.id, 'SUCCEEDED', 'deploy', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('Retest skipped');
  });

  it('does not auto-deploy after a RED retest newer than the last deploy', async () => {
    const red = { id: 'edforge-deploy-runner:rr', number: 20, status: 'FAILED', startTimeMs: 5000, env: { MODE: 'retest' } } as BuildInfo;
    const diff = baseDiffBuild();
    const { deps, started } = fakeDeps({ builds: [diff, red], mainSha: MERGE_SHA });
    const note = await chainAfterBuild(diff, diff.id, 'SUCCEEDED', 'diff', cfg, deps, 'gh-token');
    expect(started.length).toBe(0);
    expect(note).toContain('was not GREEN');
  });
});
