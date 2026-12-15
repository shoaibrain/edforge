import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from './runtime';

function fakeRuntimeApi(event: unknown) {
  const seen: { path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', body });
      if (req.url?.endsWith('/next')) {
        res.writeHead(200, { 'lambda-runtime-aws-request-id': 'req-1' });
        res.end(JSON.stringify(event));
      } else {
        res.writeHead(202).end();
      }
    });
  });
  return new Promise<{ api: string; seen: typeof seen; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ api: `127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() })),
  );
}

describe('scanner Lambda runtime loop (#1842)', () => {
  it('posts the handler result to the response endpoint', async () => {
    const { api, seen, close } = await fakeRuntimeApi({ n: 1 });
    await serve(api, async (e) => ({ got: e }), true);
    close();
    expect(seen.map((s) => s.path)).toEqual(['/2018-06-01/runtime/invocation/next', '/2018-06-01/runtime/invocation/req-1/response']);
    expect(JSON.parse(seen[1].body)).toEqual({ got: { n: 1 } });
  });

  it('reports a thrown error to the error endpoint so the invocation fails and retries', async () => {
    const { api, seen, close } = await fakeRuntimeApi({});
    await serve(api, async () => { throw new Error('clamscan failed'); }, true);
    close();
    expect(seen[1].path).toBe('/2018-06-01/runtime/invocation/req-1/error');
    expect(JSON.parse(seen[1].body)).toMatchObject({ errorMessage: 'clamscan failed', errorType: 'Error' });
  });
});
