/**
 * The outbound HTTP capability — the only way anything in this codebase reaches the network.
 *
 * Follows `docs/planning/architecture-principles-typescript.md` in ngdpbase. Two rules from
 * it shape this file:
 *
 *   "All code that touches a resource goes through that resource's manager. There is no second
 *    path." The network is such a resource here. A guard that any file can walk around by importing
 *    node:https itself is decoration, so this directory is the single door and
 *    scripts/check-http-boundary.sh fails the build when anything else opens one.
 *
 *   "Configuration binds capabilities to providers; providers supply behaviour." the egress policy is
 *    therefore read from configuration ONCE, at boot, rather than being a per-call argument. That
 *    difference matters: a per-call flag means any caller can disable the SSRF guard for one
 *    request, and the disabling looks like an ordinary option at the call site. There is no such option
 *    now: the only way to widen the guard is the operator's CIDR lists, and loopback, link-local and
 *    multicast cannot be opened at all (yourphr#897, #898).
 */
import { guardedFetch, type GuardedFetchOptions, type GuardedResponse, type Transport } from './guarded-fetch.js';
import type { Resolver } from './guardedLookup.js';
import { DEFAULT_EGRESS_POLICY, REFUSAL, isAddressAllowed, isBlockedHostname, isBlockedIp, isMechanismDenied, validateUrl, type EgressPolicy } from './ssrf.js';

export interface OutboundHttpConfig {
  /**
   * The operator's egress policy (`yourphr.security.egress.allowed-ranges` / `denied-ranges`, resolved
   * once at boot by `resolveEgressPolicy`). Absent means the built-in defaults: public addresses only.
   * Loopback, link-local and multicast stay refused whatever this says.
   */
  policy?: EgressPolicy;
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** Test seam: how a request is carried (ngdpbase's `transport`). A constructor argument, never an environment variable. */
  transport?: Transport;
  /** Test seam: how a name is resolved. */
  resolver?: Resolver;
}

/** Per-request options, minus anything that could weaken the guard. */
export type RequestOptions = Omit<GuardedFetchOptions, 'policy' | 'transport' | 'resolver'>;

export class OutboundHttp {
  private readonly config: OutboundHttpConfig;

  constructor(config: OutboundHttpConfig = {}) {
    this.config = config;
  }

  /**
   * Every hop re-checked, redirects followed by hand, body capped. See guarded-fetch.ts for why
   * Node's built-in fetch cannot be used.
   */
  async get(url: string, options: RequestOptions = {}): Promise<GuardedResponse> {
    return guardedFetch(url, {
      maxRedirects: this.config.maxRedirects,
      maxBytes: this.config.maxBytes,
      timeoutMs: this.config.timeoutMs,
      ...options,
      policy: this.config.policy ?? DEFAULT_EGRESS_POLICY,
      ...(this.config.transport ? { transport: this.config.transport } : {}),
      ...(this.config.resolver ? { resolver: this.config.resolver } : {}),
    });
  }
}

export { REFUSAL, isAddressAllowed, isBlockedHostname, isBlockedIp, isMechanismDenied, validateUrl };
export { resolveEgressPolicy, ALLOWED_RANGES_KEY, DENIED_RANGES_KEY, type ResolvedEgressPolicy } from './egressPolicy.js';
export type { EgressPolicy, Transport, Resolver };
export { InternalServiceHttp, type InternalServiceResponse, type InternalServiceLimits } from './internal-service.js';
export { SmtpRelay, SmtpError, type SmtpRelayConfig, type SmtpMessage } from './smtp.js';
export type { GuardedResponse };
