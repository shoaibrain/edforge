import { createAwsDeps } from './aws';
import { configFromEnv, handleRequest, type Deps, type HttpResponse } from './core';

interface FunctionUrlEvent {
  body?: string;
  isBase64Encoded?: boolean;
  headers?: Record<string, string | undefined>;
  requestContext?: { http?: { method?: string } };
}

let deps: Deps | undefined;

export const handler = async (event: FunctionUrlEvent): Promise<HttpResponse> => {
  const cfg = configFromEnv(process.env);
  deps ??= createAwsDeps(cfg.projectName, cfg.repository);
  const headers = Object.fromEntries(
    Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
  try {
    return await handleRequest(
      { method: event.requestContext?.http?.method ?? 'GET', headers, body },
      cfg,
      deps,
    );
  } catch (err) {
    console.log(`error: ${(err as Error).name}`);
    return { statusCode: 500, body: 'error' };
  }
};
