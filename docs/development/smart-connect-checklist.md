# SMART connect: manual golden-path checklist

The reliable end-to-end proof that a yourPHR instance can connect to a SMART provider is one manual connect with a sandbox login. Third-party login pages change too often to automate, so this page is the list to follow by hand. It takes about ten minutes.

It covers four things in order: the relay answers, the app knows which relay it uses, one sandbox connect completes, and records arrive. Vendor-specific values (client ids, scopes, logins) are not repeated here; they live in [`test-sandboxes.md`](test-sandboxes.md) and under [`../EHR-vendors/`](../EHR-vendors/README.md).

__Use synthetic sandbox patients only.__ Do the connect under a test account (Admin → Users → Make test account) or on a throwaway instance. Never commit real records or screenshots of them.

## 1. The relay answers

The relay is a separate small service ([`../../relay/README.md`](../../relay/README.md)). The provider sends the patient's browser to it, and the app then collects the authorization code from it.

| Check | Command | Expect |
|---|---|---|
| Liveness | `curl -s -o /dev/null -w '%{http_code}\n' <relay public url>/healthz` | `200` |
| Callback is reachable | `curl -s -o /dev/null -w '%{http_code}\n' '<relay public url>/callback'` | `400` ("missing code or state"). A `200` here would mean something other than the relay is answering. |
| Collecting a code needs the secret | `curl -s -o /dev/null -w '%{http_code}\n' '<relay poll url>/pending?state=x'` | `401` (no secret sent) |

If the first check fails, stop: nothing after it can work.

## 2. The app knows which relay it uses

Signed in, open `/api/secure/source/relay-config` in the browser (or read the relay card on the admin dashboard). Check:

- `ready` is `true`. It is `true` only when the shared secret (`YOURPHR_RELAY_SECRET`) is set on the app. With `ready: false` every connect fails with "no OAuth relay secret configured".
- `callback_url` is `<relay public url>/callback`. This exact address must be the redirect URI registered with the provider.
- `public_url.source` and `poll_url.source` are `configured` or `inherited`, not `default`, when you meant to use your own relay. `default` means the instance fell back to the project relay (`https://relay.nerdsbythehour.com`). That is fine if you meant it and a silent mistake if you did not.
- The same `YOURPHR_RELAY_SECRET` is set on the relay service. A mismatch shows later as "the OAuth relay rejected this server's shared secret".

The two addresses are ordinary settings on Admin → Configuration (`yourphr.relay.public-url` and `yourphr.relay.url`). The secret is the one environment variable.

## 3. One connect, end to end

1. Sign in as the test account and open Sources.
2. Pick one sandbox entry and press Connect. Allow popups for the instance's address.
3. Read the pre-connect explanation if one appears, then Continue.
4. Sign in at the provider's page with the sandbox login from [`test-sandboxes.md`](test-sandboxes.md). The popup should end on a page that says "Connected".
5. Go back to the yourPHR tab promptly: the code the relay holds lasts about a minute. The page should finish the connect on its own.

## 4. Records arrived

- The source appears under Connected Sources.
- Background Jobs (`/background-jobs`) shows a sync job for it that finishes without an error.
- Open the dashboard: the record counts went up.
- Open one record from the new source and read it.

When you are done, remove the source (Remove data) so the sandbox records do not sit beside real ones.

## When it fails

| What you see | Most likely cause | Where to look |
|---|---|---|
| "No OAuth relay secret configured" | `YOURPHR_RELAY_SECRET` is not set on the app | Check 2: `ready` |
| "The OAuth relay rejected this server's shared secret" | The secret differs between the app and the relay | Set the same value in both |
| "Timed out waiting for you to finish signing in" | The provider never reached the relay's callback, or the login took more than about a minute | The registered redirect URI must equal `callback_url`; the relay log shows "stored authorization code" when a code arrives |
| "Could not get the authorization code from the relay" | The app cannot reach the relay's poll address | Check 1, run from the app's own network |
| Provider says "redirect_uri mismatch" | The registered redirect URI is not `callback_url` | Check 2, then the vendor's page under `../EHR-vendors/` |
| Connect works, no records arrive | The provider granted too few scopes, or the sandbox patient has no data | Background Jobs shows the job and any error |

The failure messages are written in [`frontend/src/lib/utils/smart-connect-error.ts`](../../frontend/src/lib/utils/smart-connect-error.ts); a connection that fails is also recorded on Background Jobs ([`e2e/10-connect-failure.spec.ts`](../../e2e/10-connect-failure.spec.ts) checks that).
