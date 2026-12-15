import { createAwsDeps } from './aws';
import {
  handleBuildStateChange,
  isCodeBuildStateChangeEvent,
  type CodeBuildStateChangeEvent,
  type CompletionResult,
} from './completion';
import { configFromEnv, handleAgentTrigger, handleRequest, isAgentTriggerEvent, type Deps, type HttpResponse } from './core';

interface FunctionUrlEvent {
  body?: string;
  isBase64Encoded?: boolean;
  headers?: Record<string, string | undefined>;
  requestContext?: { http?: { method?: string } };
}

let deps: Deps | undefined;

export const handler = async (
  event: FunctionUrlEvent | CodeBuildStateChangeEvent | { agentTrigger: unknown },
): Promise<HttpResponse | CompletionResult> => {
  const cfg = configFromEnv(process.env);
  deps ??= createAwsDeps(cfg.projectName, cfg.repository);

  if (isCodeBuildStateChangeEvent(event)) {
    try {
      return await handleBuildStateChange(event, cfg, deps);
    } catch (err) {
      console.log(`completion error: ${(err as Error).name}`);
      throw err;
    }
  }

  if (isAgentTriggerEvent(event)) {
    try {
      return await handleAgentTrigger(event, cfg, deps);
    } catch (err) {
      console.log(`agent trigger error: ${(err as Error).name}`);
      return { statusCode: 500, body: 'error' };
    }
  }

  const httpEvent = event as FunctionUrlEvent;
  const headers = Object.fromEntries(
    Object.entries(httpEvent.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const body = httpEvent.isBase64Encoded
    ? Buffer.from(httpEvent.body ?? '', 'base64').toString('utf8')
    : (httpEvent.body ?? '');
  try {
    return await handleRequest(
      { method: httpEvent.requestContext?.http?.method ?? 'GET', headers, body },
      cfg,
      deps,
    );
  } catch (err) {
    console.log(`error: ${(err as Error).name}`);
    return { statusCode: 500, body: 'error' };
  }
};
