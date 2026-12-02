/**
 * The outbound request path for provider data (yourphr#539).
 *
 * Node's built-in `fetch` cannot be used here: it is undici, which ignores `http.Agent` and so
 * ignores the guarded DNS lookup that is the actual SSRF control. It also follows redirects
 * internally, which is precisely the step that must be inspected rather than delegated. So requests
 * go through node:http/node:https with the guarded agents, and redirects are followed by hand.
 *
 * Every hop is a fresh guarded request. That is the whole point: the validated base URL is public
 * and the server answers `302 http://169.254.169.254/…`, which no amount of checking the ORIGINAL
 * url would catch.
 */
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { DEFAULT_EGRESS_POLICY, validateUrl, REFUSAL, type EgressPolicy } from './ssrf.js';
import { guardedLookup, type Resolver } from './guardedLookup.js';

/** One response from a `Transport`: status, headers, and the body as chunks so the byte cap can stop early. */
export interface TransportResponse {
  status: number;
  headers: NodeJS.Dict<string | string[]>;
  body: AsyncIterable<Buffer>;
}

export interface TransportInit {
  method: string;
  headers: Record<string, string>;
  agent: HttpAgent | HttpsAgent;
  timeoutMs: number;
  /** A request body (a token form, a registration document), sent as given. */
  body?: Buffer;
}

/**
 * One request, one response, no redirect handling — ngdpbase's seam (yourphr#897, #899).
 *
 * Injected so the redirect, credential and limit logic can be tested without a socket, and so a test
 * can reach a fake server without any switch on the guard: the mechanism tier in ./ssrf.ts is absolute,
 * so no test opens loopback THROUGH the guard. The seam is a parameter a caller supplies, never a mode
 * the shipped module can be put into.
 */
export type Transport = (url: URL, init: TransportInit) => Promise<TransportResponse>;

export interface GuardedFetchOptions {
  /**
   * The operator's egress policy (`yourphr.security.egress.*`, resolved once at boot). Without one the
   * built-in defaults apply: public addresses only.
   */
  policy?: EgressPolicy;
  /** Refused once exceeded, rather than followed forever. */
  maxRedirects?: number;
  /** Total cap on the response body. A provider is not a reason to exhaust a family box's memory. */
  maxBytes?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /**
   * Turns the guard OFF, loopback and cloud metadata included. Retired by yourphr#898 — accepted in
   * this step only so the harnesses can move onto the injected transport first (yourphr#899).
   */
  allowInternal?: boolean;
  method?: 'GET' | 'POST';
  /** Sent form-encoded. Used by the OAuth token endpoint, which is why this exists at all. */
  form?: Record<string, string>;
  /** Sent as application/json. Used by RFC 7591 dynamic client registration (yourphr#581). */
  json?: unknown;
  /** Test seam — see `Transport`. */
  transport?: Transport;
  /** Test seam — see `Resolver`. */
  resolver?: Resolver;
}

export interface GuardedResponse {
  status: number;
  headers: NodeJS.Dict<string | string[]>;
  body: Buffer;
  /** Where the response actually came from, after redirects. */
  finalUrl: string;
  /** Every URL in the chain, for the audit trail — a redirect is a disclosure of where you went. */
  chain: string[];
}

const DEFAULTS = { maxRedirects: 5, maxBytes: 8 * 1024 * 1024, timeoutMs: 30_000 };

/** The real transport: node:http / node:https, whose agents carry the guarded lookup. */
const nodeTransport: Transport = (url, init) =>
  new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      url,
      { method: init.method, headers: init.headers, agent: init.agent, timeout: init.timeoutMs },
      (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res as AsyncIterable<Buffer> })
    );
    req.on('timeout', () => req.destroy(new Error(`timed out after ${init.timeoutMs}ms: ${url.href}`)));
    req.on('error', reject);
    req.end(init.body);
  });

export async function guardedFetch(target: string, options: GuardedFetchOptions = {}): Promise<GuardedResponse> {
  const maxRedirects = options.maxRedirects ?? DEFAULTS.maxRedirects;
  const maxBytes = options.maxBytes ?? DEFAULTS.maxBytes;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY;
  const allowInternal = options.allowInternal ?? false;
  const transport = options.transport ?? nodeTransport;

  // keepAlive: false is load-bearing. A pooled connection skips resolution on reuse, so the guard would
  // run for the first request to a host and never again.
  const agentOptions = allowInternal ? { keepAlive: false } : { lookup: guardedLookup(policy, options.resolver), keepAlive: false };
  const agents = { http: new HttpAgent(agentOptions), https: new HttpsAgent(agentOptions) };

  const chain: string[] = [];
  let current = target;
  let headers: Record<string, string> = { ...options.headers };
  const method = options.method ?? 'GET';
  const requestBody = options.form
    ? new URLSearchParams(options.form).toString()
    : options.json !== undefined
      ? JSON.stringify(options.json)
      : undefined;
  const requestContentType = options.form ? 'application/x-www-form-urlencoded' : 'application/json';

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const checked = validateUrl(current, allowInternal || policy);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }
    chain.push(current);

    const url = checked.url;
    const secure = url.protocol === 'https:';
    const response = await transport(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(requestBody === undefined
          ? {}
          : { 'content-type': requestContentType, 'content-length': String(Buffer.byteLength(requestBody)) }),
        ...headers,
      },
      agent: secure ? agents.https : agents.http,
      timeoutMs,
      ...(requestBody === undefined ? {} : { body: Buffer.from(requestBody) }),
    });

    const location = response.headers['location'];
    const next = Array.isArray(location) ? location[0] : location;
    // A POST is never replayed to a redirect target. The token endpoint carries a client secret and
    // an authorization code; following a redirect would hand both to wherever the response pointed.
    if (method === 'POST' && response.status >= 300 && response.status < 400) {
      await drain(response.body);
      throw new Error(`refusing to follow a redirect from a POST to ${url.href} — credentials would be replayed`);
    }
    if (response.status >= 300 && response.status < 400 && next) {
      await drain(response.body); // so the socket is released
      // Resolved against the current URL, because a relative Location is legal and common.
      const following = new URL(next, url);
      headers = headersForRedirect(url, following, headers);
      current = following.href;
      continue;
    }

    const body = await readCapped(response.body, maxBytes, url.href);
    return { status: response.status, headers: response.headers, body, finalUrl: url.href, chain };
  }

  throw new Error(`too many redirects (${maxRedirects}) starting at ${target}`);
}

/** Headers that carry the caller's credentials — never sent on to an origin the caller did not name. */
const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);

/**
 * The headers for the next hop of a redirect (yourphr#811).
 *
 *   - https → http is refused outright: the credential, and the response, would cross the wire in
 *     the clear, and nothing a provider serves needs it.
 *   - A different origin gets the request WITHOUT the credential headers — what the Fetch standard
 *     does for a browser. The sync's Bearer token is for the provider that issued it; a redirect to a
 *     CDN, a presigned storage URL, or anywhere else must not receive it. (A presigned URL refuses a
 *     stray Authorization header anyway, so stripping is also what makes those redirects work.)
 *   - The same origin keeps them.
 */
export function headersForRedirect(from: URL, to: URL, headers: Record<string, string>): Record<string, string> {
  if (from.protocol === 'https:' && to.protocol !== 'https:') {
    throw new Error(`refusing to follow a redirect from ${from.href} to ${to.protocol}// — it would leave HTTPS`);
  }
  if (from.origin === to.origin) return headers;
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase())));
}

/** Throws the rest of a redirect's body away so the connection is freed. */
async function drain(body: AsyncIterable<Buffer>): Promise<void> {
  try {
    for await (const _chunk of body) {
      // discarded
    }
  } catch {
    // The answer being thrown away may fail; the redirect decision does not depend on it.
  }
}

/**
 * Reads a body, refusing rather than truncating past the cap.
 *
 * Truncating would hand the caller a JSON document that parses to something different from what the
 * server sent, which is a worse failure than an error.
 */
async function readCapped(body: AsyncIterable<Buffer>, maxBytes: number, href: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`response from ${href} exceeded ${maxBytes} bytes`);
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

export { REFUSAL };
