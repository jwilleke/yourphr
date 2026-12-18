import {
  connectAcrossLoginWindow,
  extractSmartConnectErrorCode,
  formatSmartConnectFailure,
  isRetryableSmartConnectError,
} from './smart-connect-error';

function httpErr(body: {error?: string; error_code?: string}, status = 502): any {
  return {
    name: 'HttpErrorResponse',
    status,
    error: body,
  };
}

describe('smart-connect-error', () => {
  it('extracts error_code from HttpErrorResponse body', () => {
    expect(extractSmartConnectErrorCode(httpErr({error_code: 'relay_poll_timeout'}))).toBe(
      'relay_poll_timeout'
    );
    expect(extractSmartConnectErrorCode({})).toBeUndefined();
  });

  it('retries only relay_poll_timeout', () => {
    expect(isRetryableSmartConnectError(httpErr({error_code: 'relay_poll_timeout', error: 'timed out'}))).toBe(
      true
    );
    expect(isRetryableSmartConnectError(httpErr({error_code: 'relay_unauthorized', error: 'secret'}))).toBe(
      false
    );
    expect(isRetryableSmartConnectError(httpErr({error_code: 'relay_not_configured', error: 'no secret'}))).toBe(
      false
    );
  });

  it('does not retry unauthorized even when message mentions authorization code from relay', () => {
    // Regression: old regex /authorization code from relay|timed out/ retried secret mismatches.
    const err = httpErr({
      error:
        'could not retrieve authorization code from relay: relay: unauthorized — the shared secret does not match',
    });
    expect(isRetryableSmartConnectError(err)).toBe(false);
  });

  it('retries legacy timeout messages without error_code', () => {
    const err = httpErr({
      error: 'could not retrieve authorization code from relay: relay: timed out waiting for authorization code',
    });
    expect(isRetryableSmartConnectError(err)).toBe(true);
  });

  it('formatSmartConnectFailure uses distinct copy for known codes', () => {
    const timeout = formatSmartConnectFailure(
      httpErr({error_code: 'relay_poll_timeout', error: 'timed out'})
    );
    expect(timeout.toLowerCase()).toContain('connected');
    expect(timeout.toLowerCase()).toContain('60');

    const unauth = formatSmartConnectFailure(
      httpErr({error_code: 'relay_unauthorized', error: 'secret'})
    );
    expect(unauth.toLowerCase()).toContain('secret');

    const noconf = formatSmartConnectFailure(
      httpErr({error_code: 'relay_not_configured', error: 'missing'})
    );
    expect(noconf.toLowerCase()).toContain('relay.secret');
  });

  describe('connectAcrossLoginWindow (shared by connect and reconnect, yourphr#705)', () => {
    it('resolves null as soon as a connect succeeds', async () => {
      let calls = 0;
      const err = await connectAcrossLoginWindow({login_wait_seconds: 120, relay_poll_seconds: 60}, async () => { calls++; });
      expect(err).toBeNull();
      expect(calls).toBe(1);
    });

    it('retries only relay poll timeouts, at most login_wait / relay_poll times, and returns the last error', async () => {
      let calls = 0;
      const timeout = httpErr({error_code: 'relay_poll_timeout'}, 504);
      const err = await connectAcrossLoginWindow({login_wait_seconds: 120, relay_poll_seconds: 60}, async () => { calls++; throw timeout; });
      expect(calls).toBe(2);
      expect(err).toBe(timeout);
    });

    it('stops at once on anything else (a token exchange failure is not worth minutes of retries)', async () => {
      let calls = 0;
      const refused = httpErr({error: 'token exchange failed: HTTP 401'});
      const err = await connectAcrossLoginWindow({}, async () => { calls++; throw refused; });
      expect(calls).toBe(1);
      expect(err).toBe(refused);
    });
  });
});
