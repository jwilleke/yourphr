---
name: SMART connections developer guide
description: How yourPHR authenticates to an EHR when it connects and refreshes a catalog provider — public client, client secret or private_key_jwt with the instance key, and the JWK Set URL
dateModified: 2026-12-21
category: guides
relatedModules: [CatalogManager, SmartSourceClientProvider, SmartClient, client-key, SourcesManager]
---

# SMART connections developer guide

How yourPHR proves who it is to an EHR's authorization server when a patient connects a catalog provider, and on every refresh after that. What an operator sets up (the key, the login-proxy rule, Epic's activation choices) is in [deployment/smart-client-key.md](../deployment/smart-client-key.md); how each vendor registers the app is in [EHR-vendors/](../EHR-vendors/README.md). This page is the code map. What is fetched once connected is in [fhir-records-developer-guide.md](fhir-records-developer-guide.md#how-records-arrive).

## Standing rules

- Connections come from the provider catalog (`CatalogManager`): `POST /api/secure/provider-catalog/:id/authorize` and `…/connect`. The authorization request always uses PKCE (S256), whatever the entry's client authentication.
- Each catalog entry says how its token requests authenticate. The admin field (and the API's) is `token_endpoint_auth_method`; the stored column is `provider_catalog.token_auth_method`:

  | Admin / API value | Stored | What the token request sends |
  | --- | --- | --- |
  | `none` | `''` | `client_id` only: a public client |
  | `client_secret_basic` | `''` | the entry's client id and secret in an HTTP Basic header; the secret stays out of the form body, and so does `client_id`, because athenahealth refuses a request that carries credentials both ways ("Cannot supply multiple client credentials", [#1183](https://github.com/jwilleke/yourphr/pull/1183)). A public client and a `private_key_jwt` entry still send `client_id` in the body |
  | `private_key_jwt` | `private_key_jwt` | `client_assertion_type` and a one-time `client_assertion` signed with the instance key, no secret |

  `''` is the original rule: the secret if one is stored, otherwise a public client, so entries made before [#1050](https://github.com/jwilleke/yourphr/issues/1050) authenticate exactly as they did. Any other value is refused with `400` (`normalizeTokenAuthMethod` in `src/catalog/index.ts`). An update that leaves the field out keeps the stored method.
- The code exchange and every refresh authenticate the same way. A refresh finds its catalog entry by client id and FHIR base URL (`CatalogManager.refreshAuthFor`) and uses that entry's secret or method.
- __One key per instance__, not per entry: every `private_key_jwt` entry signs with it, and the instance publishes one JWK Set URL, `https://<public-host>/.well-known/jwks.json`. This follows Epic's advice for a cloud app ([#924](https://github.com/jwilleke/yourphr/issues/924)). How the key is loaded and kept is in [security-developer-guide.md](security-developer-guide.md#the-smart-client-key); its settings are in [configuration-developer-guide.md](configuration-developer-guide.md#standing-rules); the route is in [api-developer-guide.md](api-developer-guide.md#standing-rules).
- __Reconnect in place__ ([#705](https://github.com/jwilleke/yourphr/issues/705), [#1184](https://github.com/jwilleke/yourphr/pull/1184)): `POST /api/secure/source/:id/reconnect` (`CatalogManager.reconnect`) answers the authorize step for the enabled catalog entry that serves the source's FHIR server, plus `catalog_id` and `source_id`. The entry is matched by server, not client id, so a provider app re-registered under a new client still matches; several entries for one server prefer the one named like the source. A source that is not the caller's is `404`; no enabled entry for its server is `409` `no_catalog_entry`; an instance with no catalog is `501`.
- The page then finishes with the usual `…/connect` on that entry. `CatalogManager.connect` puts the new grant on the caller's existing source for that server and patient (`SourcesManager.sameSource`, then `SourcesManager.reauthorize`): new tokens, token URL, client id, granted scopes, types and capability, on the same source id, with its records and history kept. It clears the paused-sync notice and the document retries, and a catch-up sync starts. The answer is `status: 'reconnected'` instead of `'import_started'`. A second connect of the same provider lands on the same source the same way, so it never makes a duplicate.
- A reconnect finishes only on the state its `/reconnect` handed out, and only if the provider signed the person in for that source's patient. A different patient is `409` `reconnect_patient_mismatch` and nothing changes.
- A `private_key_jwt` entry on an instance with no usable key refuses at authorize, before the patient is sent to the provider, with a message naming `YOURPHR_SMART_PRIVATE_KEY` and `YOURPHR_SMART_PRIVATE_KEY_FILE`. Every other entry keeps working.
- Token requests go through `OutboundHttp` (`src/http/`), like every outbound call.
- Production activation at an EHR, and a production catalog row, wait until a non-production connect with the key works end to end ([#1051](https://github.com/jwilleke/yourphr/issues/1051)); see [deployment/smart-client-key.md](../deployment/smart-client-key.md#epic-activation-choices).

## The code

| Concern | Where |
| --- | --- |
| The entry and its method | `CatalogManager` (validates and stores `tokenAuthMethod`), `normalizeTokenAuthMethod` and the entry's wire shape in `src/catalog/index.ts`, `SqliteCatalogProvider` (`token_auth_method`, app migration `20261129120000`) |
| The admin form | `provider-catalog-admin.component` in `frontend/`: the __Client authentication__ choice, and the JWK Set URL to give the EHR |
| Choosing how a token request authenticates | `SmartSourceClientProvider.auth`: the instance key for a `private_key_jwt` entry, otherwise the secret rule |
| The token request | `SmartClient` in `src/sources/smart.ts` |
| The key, its public JWK and the assertion | `src/sources/client-key.ts`: `loadClientKey`, `publicJwks`, `clientAssertion`, `jwkThumbprint` (the default `kid`) |
| Loading the key at start | `smartClientKeyFrom` and `openStores` in `src/app.ts`; the key is passed to `SmartSourceClientProvider` and `CatalogManager` |
| The JWK Set URL | `GET /.well-known/jwks.json` in `src/server.ts`, served from `CatalogManager.publicJwks()` through `assembleApp` |
| Refresh | `SourcesManager` → `CatalogManager.refreshAuthFor` → `SmartSourceClientProvider.refresh` |
| Reconnect | `POST /api/secure/source/:id/reconnect` in `src/server.ts` → `CatalogManager.reconnect` → `…/connect` → `CatalogManager.connect` → `SourcesManager.reauthorize`; the __Reconnect__ button in `medical-sources-connected.component` |

## How to change client authentication

1. Keep the method a property of the catalog entry and the key a property of the instance. Key material never goes in the catalog, a shipped default, a fixture or a log line.
2. A new method: accept it in `normalizeTokenAuthMethod`, branch on it in `SmartClient`'s token request and in `SmartSourceClientProvider.auth`, offer it on the admin form, and show what it does in the entry's `token_endpoint_auth_method`.
3. Tests generate their keys at run time, as `src/__tests__/smart-client-key-config.test.ts` does; none is checked in.

## How you know you are done

- The unit tests pass: `src/sources/__tests__/client-key.test.ts`, `src/sources/__tests__/smart-token-auth.test.ts`, `src/__tests__/jwks-route.test.ts`, `src/__tests__/smart-client-key-config.test.ts`, `src/app/managers/__tests__/CatalogManager.test.ts` and `src/app/providers/__tests__/SqliteCatalogProvider.test.ts`.
- `npm run smart`, `npm run sync` and `npm run migrations` pass, and `make test-frontend` when the admin form changed.

## See also

- [deployment/smart-client-key.md](../deployment/smart-client-key.md): making the key, giving it to the instance, checking the URL, the login-proxy rule, Epic's activation choices, changing the key
- [EHR-vendors/epic/epic.md](../EHR-vendors/epic/epic.md), [EHR-vendors/registration-comparison.md](../EHR-vendors/registration-comparison.md), [EHR-vendors/clientid-friction.md](../EHR-vendors/clientid-friction.md): what each vendor asks for
- [FHIR/fhir-testing.md](../FHIR/fhir-testing.md): testing the SMART connect flow

## Known gaps

- The instance publishes one key. Replacing it means setting the new key and restarting; publishing the next key beside the current one before switching is not implemented ([deployment/smart-client-key.md](../deployment/smart-client-key.md#changing-the-key)).
- The key is read once at start, so a change needs a restart.
- [architecture/SMART-flow-map.md](../architecture/SMART-flow-map.md) describes the Go handlers, not this flow (see [api-developer-guide.md](api-developer-guide.md#known-gaps)).
