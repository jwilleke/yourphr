# SMART client key: `private_key_jwt` and the JWK Set URL

Some EHRs let a confidential app prove who it is with a key pair instead of a client secret. Epic shows this as two of its three choices when an organization activates the app: __JWK Set URL__ (Epic's recommendation) and __JSON Web Key Set (JWKS)__. eClinicalWorks prefers it too ([#933](https://github.com/jwilleke/yourphr/issues/933)). yourPHR supports it from [#1050](https://github.com/jwilleke/yourphr/issues/1050).

How it works, in short:

- The instance holds a __private key__ (and, optionally, a second one for non-production), set by the operator in the server's own configuration. It never goes in the provider catalog, the Admin screens, a log line, or git.
- For each token request (the code exchange and every refresh), yourPHR signs a short-lived client assertion with that key (RFC 7523, as SMART App Launch's asymmetric client authentication describes) instead of sending a secret.
- The app itself serves the __public__ half at `/.well-known/jwks.json` (production). With the optional second key it also serves `/.well-known/jwks-nonprod.json` (non-production). Those URLs are the JWK Set URLs you give the EHR. They are the same on bare metal, Docker and Kubernetes, and they need no sign-in, because an EHR cannot sign in.
- A provider catalog entry says whether it uses this key or a client secret. Client-secret and public entries keep working exactly as before.

## Production key and non-production key

Epic requires __different JWK Set URLs__ for non-production and production, and says the two URLs should publish __different keys__: if both host the same key, a leaked non-production private key (where handling is usually looser) could get production tokens. yourPHR therefore has two key slots:

| Slot | Variables | Public URL | Signs for |
| --- | --- | --- | --- |
| __Production__ (the default) | `YOURPHR_SMART_PRIVATE_KEY` / `…_FILE`, `YOURPHR_SMART_KEY_ALG`, `YOURPHR_SMART_KEY_ID` | `/.well-known/jwks.json` | catalog entries with Environment __Production__ |
| __Non-production__ (optional) | `YOURPHR_SMART_NONPROD_PRIVATE_KEY` / `…_FILE`, `YOURPHR_SMART_NONPROD_KEY_ALG`, `YOURPHR_SMART_NONPROD_KEY_ID` | `/.well-known/jwks-nonprod.json` | catalog entries with Environment __Sandbox__ |

- A Sandbox entry uses the non-production key when one is set. With no non-production key it signs with the production key instead, so an instance with one key keeps working for vendors that do not ask for two. The non-production URL then answers `404`, so the same key is never published twice. A Production entry never uses the non-production key.
- A non-production key that is the __same key__ as the production one is refused: the log says so, it is not published, and Sandbox entries sign with the production key until you give it a different one.
- Only the production URL existed before this; it has not moved.
- If you only run Epic Production, one key is enough. If you activate an Epic organization for Non-Production (Epic requires that before Production), set up both.

## 1. Make a key

Make it on the machine that will hold it, and keep it out of any repository. RSA is what Epic accepts in every mode. Make one key for production, and a second, different one for non-production if you use that slot:

```bash
umask 077
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out smart-client-key.pem
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out smart-client-key-nonprod.pem
```

RSA 2048 or larger, or EC P-256 or P-384, are accepted. yourPHR signs RSA keys with `RS384` by default (SMART App Launch names RS384 and ES384; Epic accepts RS256, RS384 and RS512). EC keys sign with `ES256` or `ES384`, by curve. Epic accepts EC keys only through a JWK Set URL, not a pasted key set.

## 2. Give it to the instance

The key is __environment-owned__ and read once at start, like the relay secret. Set __one__ of these:

| Variable | What it holds |
| --- | --- |
| `YOURPHR_SMART_PRIVATE_KEY` | The PEM private key itself. Line breaks may be written as `\n` when the value has to be on one line. |
| `YOURPHR_SMART_PRIVATE_KEY_FILE` | The path of a file holding the PEM private key. Use this for a Docker secret or a mounted Kubernetes Secret. |

Optional:

| Variable | Default | What it does |
| --- | --- | --- |
| `YOURPHR_SMART_KEY_ALG` | `RS384` for RSA; by curve for EC | `RS256`, `RS384` or `RS512` for an RSA key. |
| `YOURPHR_SMART_KEY_ID` | the key's RFC 7638 thumbprint | The `kid` published in the key set and sent in each assertion. |

The __non-production__ key takes the same four settings under `YOURPHR_SMART_NONPROD_PRIVATE_KEY`, `YOURPHR_SMART_NONPROD_PRIVATE_KEY_FILE`, `YOURPHR_SMART_NONPROD_KEY_ALG` and `YOURPHR_SMART_NONPROD_KEY_ID`, with the same rules (set one of the first two, not both). Epic advises against keeping private keys in plain environment variables or config files: prefer the `_FILE` form, with the file on a secret store or a secret mount (Docker secret, Kubernetes Secret) rather than in the image or in git.
Where that goes, by how you run yourPHR:

- __Bare metal:__ put the key file somewhere only the service user can read (`chmod 600`) and set `YOURPHR_SMART_PRIVATE_KEY_FILE` to its path in `<data>/.env` or the service unit.
- __Docker:__ mount the key as a secret or a read-only file (for example at `/run/secrets/smart-client-key.pem`) and set `YOURPHR_SMART_PRIVATE_KEY_FILE` to that path. `YOURPHR_SMART_PRIVATE_KEY` in an `env_file` also works.
- __Kubernetes:__ keep the key in a Secret (from your secret store, never a plain manifest in git). Either mount it as a file and set `YOURPHR_SMART_PRIVATE_KEY_FILE`, or inject it with `envFrom:` / `env.valueFrom.secretKeyRef` as `YOURPHR_SMART_PRIVATE_KEY`.

On start, the log says `SMART client key: RS384, kid … — public JWK Set served at /.well-known/jwks.json`, and with a second key `SMART non-production client key: RS384, kid … — public JWK Set served at /.well-known/jwks-nonprod.json`. If the key is set but unusable (unreadable file, not a private key, too small, wrong `alg`, both variables set), the log says why without showing the key. The instance still starts, every other provider keeps working, and entries that use the key refuse to connect with a message naming the setting.

The private key is masked on __Admin → Configuration__ and struck from log lines like the other secrets.

## 3. Check the public URL

```bash
curl -s https://<your-host>/.well-known/jwks.json           # production
curl -s https://<your-host>/.well-known/jwks-nonprod.json   # non-production, when that key is set
```

The two must show different `kid` and `n` values. Each answers `{"keys":[{"kty":"RSA","n":"…","e":"AQAB","kid":"…","alg":"RS384","use":"sig"}]}`, which is public key material only. With no key configured for that slot it answers `404`. Responses carry `Cache-Control: public, max-age=3600`.

### If a login proxy sits in front of the app

yourPHR does not need one, but an install may put one in front (Authentik, oauth2-proxy, an `auth_request` in nginx, a Traefik forward-auth middleware, and so on). If it requires sign-in for every path, the EHR gets a login page instead of the key set and every token request fails.

The proxy must let __only the key-set paths you register with the EHR__ through without sign-in: `GET /.well-known/jwks.json` (production) and, if you use the non-production key, `GET /.well-known/jwks-nonprod.json`. Both are exact paths. Open nothing else. The app's own session rules still guard everything under `/api/secure`, but the proxy is the outer wall and should stay closed everywhere else.

The EHR must also be able to __reach__ that URL over HTTPS from the internet. A host that is LAN-only, or has no public DNS record, cannot serve as a JWK Set URL even with the proxy rule in place. Publish those exact paths on a public hostname. Epic checks, whenever you save a JWK Set URL, that it is served over TLS, is publicly reachable and needs no authentication, and expects it not to change over time.

## 4. Mark the catalog entry

On __Admin → Provider Catalog__, edit the entry and set __Client authentication__ to __JSON Web Key Set — this instance's key (private_key_jwt)__. Leave the client secret empty. The form shows the JWK Set URL to give the EHR: the production URL for a Production entry, the non-production URL for a Sandbox entry. Through the API, the field is `token_endpoint_auth_method`: `private_key_jwt`, `client_secret_basic` or `none`. The last two mean the original rule: the secret if one is stored, otherwise a public client.

## Epic activation choices

When an Epic organization activates the app, it asks how the app authenticates:

| Epic choice | What to enter | Notes |
| --- | --- | --- |
| __JWK Set URL__ (Epic recommends) | Non-Production: `https://<your-public-host>/.well-known/jwks-nonprod.json`. Production: `https://<your-public-host>/.well-known/jwks.json` | Epic fetches the key set itself, so a key change needs no change at Epic. Epic's advice for a cloud app ([#924](https://github.com/jwilleke/yourphr/issues/924)) is to reuse the __app-level__ URLs for every organization. Epic requires a different URL for Non-Production and for Production, which is why there are two. |
| __JSON Web Key Set (JWKS)__ | Paste the JSON that the matching URL returns | Works for a host Epic cannot reach. Every key change means pasting again at every organization. RSA only (Epic keeps only `kty`, `n` and `e`). |
| __Client Secret__ | The secret, in the catalog entry | Unchanged. Epic recommends a separate secret per organization and per environment. |

Epic expects the assertion's `iss` and `sub` to be the client id, `aud` the token endpoint, a unique `jti`, and `exp` no more than five minutes ahead. yourPHR sets `exp` four minutes ahead. After a key is uploaded or changed, Epic can take time to pick it up, so allow for that before testing.

Do not activate Production, and do not add a production catalog row, until a non-production connect with the key works end to end ([#1051](https://github.com/jwilleke/yourphr/issues/1051)).

### Registering the URLs with Epic (operator steps, app 62263)

1. Make the two keys (section 1) and give them to the instance (section 2). Restart. Check both URLs from outside your network (section 3): different `kid`, HTTP 200, no sign-in page.
2. Make sure the login proxy and the public route let those two exact paths through (section 3).
3. In [Epic on FHIR → Developer Management → app 62263](https://fhir.epic.com/Developer/Management?id=62263), enter the __Non-Production JWK Set URL__ (`…/jwks-nonprod.json`) and the __Production JWK Set URL__ (`…/jwks.json`). Epic allows changing a JWK Set URL on an app that is already Ready for Production, and checks TLS, public reachability and no-authentication when you save.
4. At each organization's activation screen (Non-Production first, then Production), choose __JWK Set URL__ and use the app-level URL. Do not choose Client Secret for Production.
5. On __Admin → Provider Catalog__, set the entry's __Client authentication__ to __JSON Web Key Set__. A Sandbox entry then signs with the non-production key, a Production entry with the production key.
6. Test a Non-Production connect first. Production, and its catalog row, come after ([#1051](https://github.com/jwilleke/yourphr/issues/1051)).

## Changing the key

Each slot publishes one key. To replace a key, set the new one and restart. The URL then publishes only the new key, and an EHR that cached the old one refuses assertions until it fetches again. For a JWK Set URL that is usually short. For a pasted key set it lasts until the new set is pasted at every organization. Publishing the next key beside the current one before switching is not implemented yet.
