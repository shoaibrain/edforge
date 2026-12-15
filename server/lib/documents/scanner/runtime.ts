import * as exported from './handler';

type Handler = (event: unknown) => Promise<unknown>;

/** Minimal Lambda Runtime API loop, so the image needs no native runtime-interface client. */
export async function serve(api: string, fn: Handler, once = false): Promise<void> {
  const base = `http://${api}/2018-06-01/runtime/invocation`;
  for (;;) {
    let next: Response;
    try {
      next = await fetch(`${base}/next`);
    } catch {
      // the long poll can be cut while the sandbox is frozen; ask again
      continue;
    }
    const id = next.headers.get('lambda-runtime-aws-request-id');
    const event: unknown = await next.json();
    try {
      const result = await fn(event);
      await fetch(`${base}/${id}/response`, { method: 'POST', body: JSON.stringify(result ?? null) });
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      await fetch(`${base}/${id}/error`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ errorMessage: e.message, errorType: e.name }),
      });
    }
    if (once) return;
  }
}

if (require.main === module) {
  const api = process.env.AWS_LAMBDA_RUNTIME_API;
  const target = process.argv[2] ?? process.env._HANDLER ?? '';
  const fn = (exported as unknown as Record<string, Handler | undefined>)[target.split('.').pop() ?? ''];
  if (!api || typeof fn !== 'function') {
    console.error(JSON.stringify({ msg: 'scanner cannot start', target, hasApi: Boolean(api) }));
    process.exit(1);
  }
  serve(api, fn).catch((err) => {
    console.error(JSON.stringify({ msg: 'scanner runtime stopped', err: String(err) }));
    process.exit(1);
  });
}
