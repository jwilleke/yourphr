/**
 * How the harnesses and E2E reach their fake servers (yourphr#899), the way ngdpbase's tests do:
 * through a transport passed in code, never through a mode the shipped app can be put into.
 *
 * The outbound guard refuses loopback whatever the configuration says, so a fake server is given a NAME
 * under `.test` (reserved by RFC 6761, never a real host) and this transport answers for that name by
 * connecting to 127.0.0.1 on the port the URL carries. The guard still judges the URL first — a `.test`
 * name is not an address — and the transport is handed in by the harness, so:
 *
 *   - no test opens loopback THROUGH the guard (that tier is absolute);
 *   - a name that is not `.test` is refused here too, so a harness cannot reach out by accident;
 *   - the fixtures keep generating their own absolute links from the Host header, which this keeps as
 *     the name the client used.
 *
 * Lives in scripts/, not src/: nothing the server ships can import it.
 */
import { request } from 'node:http';
import type { Transport } from '../../src/http/index.js';

/** The name every fake server answers to. */
export const FAKE_HOST = 'fake.test';

/** The origin (base URL) of a fake server listening on `port`, as a client names it. */
export function fakeOrigin(port: number, host = FAKE_HOST): string {
  return `http://${host}:${port}`;
}

/** A transport that carries `http://<name>.test:<port>/…` to the fixture server on 127.0.0.1:<port>. */
export function fakeHostTransport(): Transport {
  return (url, init) =>
    new Promise((resolve, reject) => {
      if (!url.hostname.endsWith('.test')) {
        reject(new Error(`fake transport: ${url.hostname} is not a .test fake host`));
        return;
      }
      if (url.protocol !== 'http:') {
        reject(new Error(`fake transport: fixtures speak http, not ${url.protocol}`));
        return;
      }
      const req = request(
        { host: '127.0.0.1', port: url.port === '' ? 80 : Number(url.port), path: `${url.pathname}${url.search}`, method: init.method, headers: { ...init.headers, host: url.host }, timeout: init.timeoutMs },
        (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res as AsyncIterable<Buffer> })
      );
      req.on('timeout', () => req.destroy(new Error(`timed out after ${init.timeoutMs}ms: ${url.href}`)));
      req.on('error', reject);
      req.end(init.body);
    });
}
