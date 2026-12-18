/**
 * Real AWS and GitHub calls for the webhook bridge. The AWS SDK clients come
 * from the Node 22 Lambda runtime (bundling marks @aws-sdk/* external), so
 * they are imported lazily and this file is not loaded by the unit tests.
 */
import type { BuildInfo, Deps, StartBuildInput } from './core';

type EnvVar = { name?: string; value?: string };
type RawPhase = { phaseType?: string; phaseStatus?: string; durationInSeconds?: number };
type RawBuild = {
  id?: string;
  buildNumber?: number;
  projectName?: string;
  buildStatus?: string;
  resolvedSourceVersion?: string;
  startTime?: Date | string | number;
  endTime?: Date | string | number;
  environment?: { environmentVariables?: EnvVar[] };
  exportedEnvironmentVariables?: EnvVar[];
  phases?: RawPhase[];
  logs?: { groupName?: string; streamName?: string };
};

const toEpochMs = (v: Date | string | number | undefined): number | undefined => {
  if (v === undefined) return undefined;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  const parsed = Date.parse(v);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const toBuildInfo = (b: RawBuild): BuildInfo => ({
  id: b.id ?? '',
  number: b.buildNumber,
  projectName: b.projectName,
  status: b.buildStatus,
  resolvedSourceVersion: b.resolvedSourceVersion,
  startTimeMs: toEpochMs(b.startTime),
  endTimeMs: toEpochMs(b.endTime),
  env: Object.fromEntries(
    (b.environment?.environmentVariables ?? []).map((v) => [v.name ?? '', v.value ?? '']),
  ),
  exportedEnv: b.exportedEnvironmentVariables
    ? Object.fromEntries(b.exportedEnvironmentVariables.map((v) => [v.name ?? '', v.value ?? '']))
    : undefined,
  logRef:
    b.logs?.groupName && b.logs?.streamName ? { group: b.logs.groupName, stream: b.logs.streamName } : undefined,
  phases: b.phases?.map((p) => ({
    phaseType: p.phaseType,
    phaseStatus: p.phaseStatus,
    durationInSeconds: p.durationInSeconds,
  })),
});

export function createAwsDeps(projectName: string, repository: string, cacheMs = 5 * 60_000): Deps {
  const cache = new Map<string, { value: string; at: number }>();

  /* eslint-disable @typescript-eslint/no-explicit-any */
  let codebuild: any;
  let ssm: any;
  let cwl: any;
  const cb = async () => {
    if (!codebuild) {
      const mod: any = await import('@aws-sdk/client-codebuild');
      codebuild = { mod, client: new mod.CodeBuildClient({}) };
    }
    return codebuild;
  };
  const sm = async () => {
    if (!ssm) {
      const mod: any = await import('@aws-sdk/client-ssm');
      ssm = { mod, client: new mod.SSMClient({}) };
    }
    return ssm;
  };
  const logsClient = async () => {
    if (!cwl) {
      const mod: any = await import('@aws-sdk/client-cloudwatch-logs');
      cwl = { mod, client: new mod.CloudWatchLogsClient({}) };
    }
    return cwl;
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */

  return {
    async getParameter(name: string): Promise<string> {
      const hit = cache.get(name);
      if (hit && Date.now() - hit.at < cacheMs) return hit.value;
      const { mod, client } = await sm();
      const res = await client.send(new mod.GetParameterCommand({ Name: name, WithDecryption: true }));
      const value = res.Parameter?.Value;
      if (!value) throw new Error(`parameter ${name} is empty`);
      cache.set(name, { value, at: Date.now() });
      return value;
    },

    async getSwitch(name: string): Promise<string> {
      const { mod, client } = await sm();
      try {
        const res = await client.send(new mod.GetParameterCommand({ Name: name }));
        return res.Parameter?.Value ?? '';
      } catch (err) {
        if ((err as Error).name === 'ParameterNotFound') return '';
        throw err;
      }
    },

    async putRecord(name: string, value: string): Promise<void> {
      const { mod, client } = await sm();
      await client.send(new mod.PutParameterCommand({ Name: name, Value: value, Type: 'String', Overwrite: true }));
    },

    async githubGet<T>(path: string, token: string): Promise<T> {
      const res = await fetch(`https://api.github.com${path}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'edforge-deploy-runner-webhook',
        },
      });
      if (!res.ok) throw new Error(`GitHub read failed with ${res.status}`);
      return (await res.json()) as T;
    },

    async startBuild(input: StartBuildInput): Promise<BuildInfo> {
      const { mod, client } = await cb();
      const res = await client.send(
        new mod.StartBuildCommand({
          projectName,
          sourceVersion: input.sourceVersion,
          ...(input.computeType ? { computeTypeOverride: input.computeType } : {}),
          environmentVariablesOverride: Object.entries(input.env).map(([name, value]) => ({
            name,
            value,
            type: 'PLAINTEXT',
          })),
        }),
      );
      return toBuildInfo(res.build ?? {});
    },

    async getBuilds(ids: string[]): Promise<BuildInfo[]> {
      if (ids.length === 0) return [];
      const { mod, client } = await cb();
      const res = await client.send(new mod.BatchGetBuildsCommand({ ids }));
      return ((res.builds ?? []) as RawBuild[]).map(toBuildInfo);
    },

    async recentBuildIds(limit: number): Promise<string[]> {
      const { mod, client } = await cb();
      const res = await client.send(new mod.ListBuildsForProjectCommand({ projectName, sortOrder: 'DESCENDING' }));
      return ((res.ids ?? []) as string[]).slice(0, limit);
    },

    async getLogTail(build: BuildInfo, maxLines: number): Promise<string[]> {
      if (!build.logRef || build.logRef.group !== `/aws/codebuild/${projectName}`) return [];
      const { mod, client } = await logsClient();
      const res = await client.send(
        new mod.GetLogEventsCommand({
          logGroupName: build.logRef.group,
          logStreamName: build.logRef.stream,
          limit: maxLines,
          startFromHead: false,
        }),
      );
      return ((res.events ?? []) as Array<{ message?: string }>).map((e) => e.message ?? '');
    },

    async postComment(issue: number, body: string, token: string): Promise<void> {
      const res = await fetch(`https://api.github.com/repos/${repository}/issues/${issue}/comments`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'edforge-deploy-runner-webhook',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body }),
      });
      if (!res.ok) throw new Error(`GitHub comment failed with ${res.status}`);
    },

    now: () => Date.now(),
    log: (message: string) => console.log(message),
  };
}
