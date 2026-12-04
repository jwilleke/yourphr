# Connected devices: the contract for mobile device apps

For developers of a __mobile device app__ (a phone app that reads Apple Health or Google Health Connect) or a connected scale, cuff or meter that sends readings to a patient's yourPHR instance. This is what yourPHR guarantees today. The design and its decisions are in [2026-09-30-device-write-scope-and-consent-grant.md](../planning/2026-09-30-device-write-scope-and-consent-grant.md) ([#807](https://github.com/jwilleke/yourphr/issues/807)). Built in [#808](https://github.com/jwilleke/yourphr/issues/808) and [#809](https://github.com/jwilleke/yourphr/issues/809) as part of [#810](https://github.com/jwilleke/yourphr/issues/810).

> __Status.__ Setup, keys, refresh, pausing and the write gate are live. Sample upload and the sync-state read answer only when an operator also turns on `yourphr.health.enabled` (off by default), and that switch works only on an instance whose database key is set. With health left off, those routes answer `404` after the gate. With health turned on but `YOURPHR_DATABASE_ENCRYPTION_KEY` unset, they answer `503` and name that variable — the same sentence the boot log writes — and they do not ask the device to retry. A device key may upload only when `yourphr.health.device-intake.enabled` is on as well (also off by default); with it off, a device's sample upload answers `403` and is not logged as an upload, and only a signed-in session can upload.

## What a device may do

- __One write:__ add health samples (`POST /api/secure/health/samples`). One read: its own sync state (`GET /api/secure/health/sync-state`).
- __Nothing else.__ A device key reads nothing of the patient's record, cannot manage devices or keys, and cannot reach any other route. Every request it makes is recorded in the patient's access log under the name the patient gave it.
- __For as long as the patient allows__, up to the instance's maximum (30 days by default). Only the patient, signed in, can extend it.
- __Off by default.__ An operator turns it on with `yourphr.devices.enabled` in Admin → Configuration.

## Setup: how a device gets its keys

1. The patient opens __Settings → Connected devices__, names the device, chooses how long to allow it, and confirms with their password.
2. yourPHR shows a __one-time setup code__, once. It is valid for `yourphr.devices.setup-code-minutes` (10 by default) and works a single time. It is shown three ways:
   - a __QR code__ whose text is JSON:

     ```json
     { "v": 1, "server": "https://phr.example.org/api", "code": "yphr_setup_…" }
     ```

   - an __Open in app__ link: `yourphr-device://claim?server=<url-encoded server>&code=<url-encoded code>`
   - the code itself, for typing in.

   `server` is the API base. Every path below is relative to it: `<server>/device/claim` is `https://phr.example.org/api/device/claim`.
3. The app __claims__ the code.

The code grants nothing until an app claims it, and it works once. Treat it as a secret: never log it, never send it anywhere but the patient's own server.

### `POST <server>/device/claim`

No authentication. Rate-limited per client IP, as sign-in is.

```http
POST /api/device/claim
Content-Type: application/json

{ "code": "yphr_setup_…" }
```

`200`:

```json
{
  "success": true,
  "data": {
    "access_token": "yphr_at_…",
    "token_type": "Bearer",
    "expires_in": 86400,
    "refresh_token": "yphr_rt_…",
    "grant_ends_at": "2026-10-30T14:02:11.000Z",
    "label": "Jim's iPhone — Apple Health"
  }
}
```

- `expires_in`: seconds the access token lives (`yourphr.devices.key-ttl-hours`, 24 by default). It is never later than `grant_ends_at`.
- `grant_ends_at`: when the patient's permission ends. No refresh can go past it.
- `label`: what the patient called the device. Show it, so the person knows which permission this is.

`401` `{ "success": false, "error": "that setup code is not valid — ask the patient to show a new one" }`: the code is wrong, used or expired, or the permission has ended. Ask the patient to add the device again.

## Using the access token

Send it on every call as `Authorization: Bearer yphr_at_…`. Never in a query string, and never as a cookie.

- `401` from an upload means the key is dead (expired, rotated, or the permission ended). Refresh. If the refresh is refused, stop and tell the person.
- `403` means this key may not do that. It is a bug in the app, not something to retry.
- `503` with `Retry-After` from an upload means the server could not save it right now. Nothing from that upload counts yet. Keep the readings queued, wait the seconds `Retry-After` gives, and send the same upload again, with the same `uuid`s and anchors ([#991](https://github.com/jwilleke/yourphr/issues/991)).

## Staying connected: `POST <server>/device/token`

The access token lasts a day; the __refresh token__ lasts until the permission ends. Trade the refresh token for a fresh pair before or after the access token expires. A phone that was off for a weekend resumes on its own, as long as the permission has not ended.

```http
POST /api/device/token
Content-Type: application/json

{ "refresh_token": "yphr_rt_…" }
```

`200` returns the same shape as the claim, with a __new__ access token and a __new__ refresh token. Every earlier access token of this device stops working at once.

__A refresh token works once.__ This is the rule an app must get right (OAuth 2.0 rotation with reuse detection, [RFC 9700 §4.14](https://www.rfc-editor.org/rfc/rfc9700#section-4.14)):

- Save the new refresh token __before__ using the new access token, and replace the old one atomically. A crash between the two must leave the app holding the new one.
- If yourPHR ever sees a refresh token that was already used, it assumes it was copied. It __revokes the whole permission__, and the patient sees "a copied key was used" in their access log. The real device is then locked out too, until the patient adds it again. That's deliberate.
- Never retry a refresh with the same token after a network error you can't classify. Keep the pair, and only discard the old refresh token once the response carrying the new one has been saved.

Refusals:

| Status | `error` | Meaning | What the app does |
|---|---|---|---|
| `401` | "this device is no longer allowed to add to the record — the patient can connect it again" | revoked, ended, a copied refresh token, or the patient's sign-out-everywhere or password change | stop; tell the person to add the device again in yourPHR |
| `403` | "paused: yourPHR received nothing from this device for N days — the patient can resume it" | paused for inactivity ([#809](https://github.com/jwilleke/yourphr/issues/809)) | stop; tell the person to resume it in Settings → Connected devices. The same refresh token works again once they do |
| `429` | "too many requests — try again shortly" | rate limit; `Retry-After` gives seconds | wait, then retry |

## What ends or pauses a permission

- __The patient removes it__, or it reaches `grant_ends_at` without being extended.
- __The patient changes their password or signs out everywhere.__ Every device permission ends with their sessions.
- __A used refresh token is presented again__ (see above).
- __Nothing is uploaded__ for `yourphr.devices.inactive-after-days` (90 by default; [#861](https://github.com/jwilleke/yourphr/issues/861)). The permission is __paused__, not ended: keys stop, the patient is told, and they can resume it. Phones and scales get replaced and sold, and the old credential should not live on. Refreshing does not count as activity; uploading does.

The patient is reminded before the end (`yourphr.devices.notice-days`, 7 and 1 days by default) and can extend from Settings. Extending never needs anything from the app.

## Uploading samples

`POST <server>/secure/health/samples` with the access token. A signed-in session may call it too. A device key may not call the chart reads (`/samples` GET, `/series`, `/metrics`, `/bundle`, `/observation`). The agent gate refuses them first, and the health manager refuses them again with `403` before it reads `phd-samples.db` ([#1020](https://github.com/jwilleke/yourphr/issues/1020)), so no other way into the manager reads the raw samples either.

The body is either a vendor batch or a FHIR Bundle of Observations. At most 5,000 samples. A sample that fails validation is counted in `rejected` and does not abort the rest.

```json
{
  "device": { "device_id": "iphone-1", "name": "Jim's iPhone" },
  "samples": [
    {
      "uuid": "hr-1",
      "type": "HKQuantityTypeIdentifierHeartRate",
      "start": "2026-09-30T07:15:00-04:00",
      "end": "2026-09-30T07:15:00-04:00",
      "value": 72,
      "unit": "count/min",
      "source_name": "Apple Watch"
    }
  ],
  "anchors": { "heart_rate": "opaque-anchor" }
}
```

- `uuid` is the caller's id. Sending it again updates that sample. `metadata.deleted: true` removes it and rewrites the day it belonged to. An Observation with `status: "entered-in-error"` and that same identifier, and no new time, removes it the same way: the stored start, end, and local day are kept. A deletion for an identifier that was never stored is ignored.
- `type` is the vendor key (`HKQuantityTypeIdentifierHeartRate`, `HeartRateRecord`). A FHIR Observation may be sent instead, inside `samples` or as `Bundle.entry[].resource`.
- `start` and `end` are RFC 3339 with an explicit offset (`2026-09-30T07:15:00-04:00` or `…Z`). Anything else is refused, never guessed in the server's timezone.
- Health Connect sleep stages use Health Connect's own numbers and names (`4` is light sleep, `STAGE_TYPE_SLEEPING_LIGHT`). HealthKit's numbers are a different list (`4` is deep sleep) and are not accepted on a Health Connect type.
- `anchors` is optional. Each value is an opaque string yourPHR stores and returns unchanged, at most 1024 characters. A longer value is refused, and that refusal rejects the samples in the same request. At most 32 anchors.

`200` data:

```json
{ "received": 1, "accepted": 1, "stored": 1, "duplicates": 0, "rejected": 0 }
```

`errors`, when present, is `{ "uuid", "type", "reason" }[]`, at most 50 reasons.

Only a `200` means the readings are stored. Remove them from your queue then, not before. Sending an upload again after a `503`, a timeout or a lost connection is always safe: each `uuid` is stored once, the day it belongs to is rebuilt, and the anchors move only when an upload succeeds.

### `GET <server>/secure/health/sync-state`

The device's own anchors. Optional `device_id` limits the list. `200` data is an array of `{ "device_id", "metric_type", "anchor", "last_sample_end_time", "last_synced_at", "device_name" }`.

## Rules the data must follow

Decided on [#314](https://github.com/jwilleke/yourphr/issues/314):

- __Every date-time is RFC 3339 with an explicit offset.__ The rule above is the check.
- What a device sends is recorded as __patient-generated health data (PGHD)__, credited to the device by the name the patient gave it, and never mixed with what a clinician recorded. See the published code system at <https://yourphr.org/fhir/CodeSystem/record-origin>.
- High-frequency series (heart rate, steps, oxygen saturation) are kept raw and also written as one Observation per local day. Steps from two sources on the same local day keep the larger total and do not add the other source, even when the intervals do not overlap. Other daily series average every sample, with no source priority. Spot readings (blood pressure, weight, temperature) are stored as their own Observations.

## Charts

`GET <server>/secure/health/series` takes `mode=points`, `hour`, `day`, `daily-stats` or `stages`. The Health page picks the mode from the chart and the range:

- __24h and 5d.__ Line charts for high-frequency series (heart rate, resting heart rate, heart-rate variability, oxygen saturation) read the raw samples with `mode=points`, up to 2000 points. Above that the server averages them into time buckets and sets `downsampled`, and the chart says it is summarized.
- __Steps at 24h and 5d__ use `mode=hour`: one bar per hour, summed per source. Each hour keeps the larger source total, the same rule as the daily total, so a watch and a phone are not added together. Step bars are never drawn from averaged values.
- __Spot readings__ (weight, blood pressure, temperature) always come from their Observations in the record, at every range.
- __30d, 90d and all__ read the daily Observations (`day`, `daily-stats`, `stages`).
- __Time zones.__ The 24h and 5d windows are rolling windows of UTC instants ending now, and hourly step bars are UTC hours. Those match local hours except in zones with a 30- or 45-minute offset. Daily buckets use the local day the sample was recorded in.

## Storage in the app

- Keep the refresh token in the platform's secure store (iOS Keychain, Android Keystore-backed storage), never in plain preferences, logs or crash reports.
- Keep the access token in memory when you can. It is short-lived by design.
- Store `server` with the tokens. One app can hold permissions to more than one patient's server.
- Keep readings that are waiting to upload in an encrypted queue, with its key in the same secure store. Remove a reading from the queue only after the upload that carried it answered `200`.
- Uploads happen when the phone's system lets the app run. Never promise the person real-time delivery.

## How the server protects readings

The server stores readings locked with its own database key, the same as every record, so an upload works while the patient is signed out. Your access token only proves the device may add readings; it is not an encryption key. Each reading you send is kept as it arrived, and that stored copy is its original. ([#991](https://github.com/jwilleke/yourphr/issues/991))

## Related

- [#314](https://github.com/jwilleke/yourphr/issues/314): wearables and connected devices, and the [review](../planning/2026-09-30-yourphr-314-device-review.md)
- [authorization-framework.md](../planning/authorization-framework.md): the auth plan. RFC 8628 for devices with their own screen is a later path ([ngdpbase#1526](https://github.com/jwilleke/ngdpbase/issues/1526))
- [agent-access-policy.md](../architecture/agent-access-policy.md): the read-only agent tokens this builds on
