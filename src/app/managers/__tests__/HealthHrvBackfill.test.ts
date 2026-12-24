/**
 * The one-time HRV (SDNN) daily rollup backfill (yourphr#1018).
 *
 * heart_rate_variability_sdnn was missing from HIGH_FREQUENCY until #1016, so HRV synced before
 * that has raw rows in phd-samples.db and no daily Observation. The tests make that state by
 * ingesting normally and then dropping the daily Observations the ingest wrote.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStores, type Stores } from '../../../app.js';
import { TEST_DATABASE_KEY } from './testDatabaseKey.js';
import { ApiContext } from '../../../framework/ApiContext.js';

const PASSWORD = 'a-long-enough-password';
const ENV = { YOURPHR_DATABASE_ENCRYPTION_KEY: TEST_DATABASE_KEY, YOURPHR_HEALTH_ENABLED: 'true', YOURPHR_DEVICES_ENABLED: 'true', YOURPHR_HEALTH_DEVICE_INTAKE_ENABLED: 'true' };

let dir: string;
let s: Stores;
let jim: ApiContext;

async function open(): Promise<void> {
  s = await openStores(dir, ENV);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'health-hrv-backfill-'));
  await open();
  await s.users.createUser(ApiContext.system('test', 'test', s.engine), 'jim', PASSWORD);
  jim = ApiContext.system('test', 'jim', s.engine);
});

afterEach(async () => {
  await s.close();
  rmSync(dir, { recursive: true, force: true });
});

function hrv(uuid: string, value: number, start: string) {
  return { uuid, type: 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN', start, end: start, value, unit: 'ms' };
}

function steps(uuid: string, value: number, start: string) {
  return { uuid, type: 'HKQuantityTypeIdentifierStepCount', start, end: start, value, unit: 'count', source_name: 'Apple Watch' };
}

async function observations(ctx: ApiContext = jim): Promise<Record<string, unknown>[]> {
  return s.engine.managers.records.list(ctx, 'Observation');
}

/** The stored daily Observations, without the bookkeeping that changes on every write. */
async function snapshot(ctx: ApiContext = jim): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const row of await observations(ctx)) {
    const raw = { ...(row['resource_raw'] as Record<string, unknown>) };
    delete raw['meta'];
    out[String(row['source_resource_id'])] = { source: row['source_id'], raw };
  }
  return out;
}

/** Drop daily Observations, as a sync before #1016 never wrote the HRV ones. */
async function dropDaily(prefix: string, ctx: ApiContext = jim): Promise<void> {
  for (const row of await observations(ctx)) {
    const id = String(row['source_resource_id']);
    if (id.startsWith(prefix)) await s.engine.managers.records.releaseDeviceRollup(ctx, String(row['source_id']), id);
  }
}

describe('HRV daily rollup backfill (yourphr#1018)', () => {
  it('rolls existing HRV samples into the same daily Observations ingest writes', async () => {
    const health = s.engine.managers.health;
    await health.ingest(jim, {
      device: { device_id: 'watch' },
      samples: [
        hrv('h1', 40, '2026-08-24T06:00:00-04:00'),
        hrv('h2', 50, '2026-08-24T18:00:00-04:00'),
        hrv('h3', 61, '2026-08-25T07:00:00-04:00'),
        steps('s1', 1200, '2026-08-24T09:00:00-04:00'),
        { uuid: 'w1', type: 'HKQuantityTypeIdentifierBodyMass', start: '2026-08-24T08:00:00-04:00', end: '2026-08-24T08:00:00-04:00', value: 70, unit: 'kg' },
      ],
    });
    const ingested = await snapshot();
    expect(Object.keys(ingested)).toEqual(expect.arrayContaining([
      'pghd-heartratevariabilitysdnn-2026-08-24',
      'pghd-heartratevariabilitysdnn-2026-08-25',
    ]));

    await dropDaily('pghd-heartratevariabilitysdnn-');
    expect(Object.keys(await snapshot()).some((id) => id.startsWith('pghd-heartratevariabilitysdnn-'))).toBe(false);

    await health.backfillHrvDailyRollups();
    expect(await snapshot()).toEqual(ingested);

    // Daily HRV now charts from the record, with no fallback to raw samples.
    const daily = await health.series(jim, {
      metricTypes: ['heart_rate_variability_sdnn'], mode: 'day',
      startAfter: '2026-08-24T00:00:00Z', startBefore: '2026-08-26T00:00:00Z',
    });
    expect(daily.total).toBe(2);
  });

  it('is idempotent: running it again, and after a restart, writes nothing new', async () => {
    const health = s.engine.managers.health;
    await health.ingest(jim, { device: { device_id: 'watch' }, samples: [hrv('h1', 40, '2026-08-24T06:00:00Z')] });
    await dropDaily('pghd-heartratevariabilitysdnn-');
    await health.backfillHrvDailyRollups();
    const once = await snapshot();
    const count = (await observations()).length;
    await health.backfillHrvDailyRollups();
    await health.backfillHrvDailyRollups();
    expect(await snapshot()).toEqual(once);
    expect((await observations()).length).toBe(count);

    await s.close();
    await open();
    expect(await snapshot()).toEqual(once);
    expect((await observations()).length).toBe(count);
  });

  it('leaves a day that already has its Observation as it is', async () => {
    const health = s.engine.managers.health;
    await health.ingest(jim, {
      device: { device_id: 'watch' },
      samples: [hrv('h1', 40, '2026-08-24T06:00:00Z'), hrv('h2', 44, '2026-08-25T06:00:00Z')],
    });
    const kept = (await observations()).find((row) => row['source_resource_id'] === 'pghd-heartratevariabilitysdnn-2026-08-24');
    await dropDaily('pghd-heartratevariabilitysdnn-2026-08-25');
    await health.backfillHrvDailyRollups();
    const after = await observations();
    expect(after.find((row) => row['source_resource_id'] === 'pghd-heartratevariabilitysdnn-2026-08-24')).toEqual(kept);
    expect(after.filter((row) => String(row['source_resource_id']).startsWith('pghd-heartratevariabilitysdnn-'))).toHaveLength(2);
  });

  it('leaves non-HRV samples and their rollups untouched', async () => {
    const health = s.engine.managers.health;
    await health.ingest(jim, {
      device: { device_id: 'watch' },
      samples: [
        steps('s1', 1200, '2026-08-24T09:00:00Z'),
        { uuid: 'hr1', type: 'HKQuantityTypeIdentifierHeartRate', start: '2026-08-24T09:00:00Z', end: '2026-08-24T09:00:00Z', value: 70, unit: 'count/min' },
      ],
    });
    const before = await snapshot();
    const rawBefore = await health.list(jim, {});
    await health.backfillHrvDailyRollups();
    expect(await snapshot()).toEqual(before);
    expect(await health.list(jim, {})).toEqual(rawBefore);
  });

  it('keeps accounts apart', async () => {
    await s.users.createUser(ApiContext.system('test', 'test', s.engine), 'ana', PASSWORD);
    const ana = ApiContext.system('test', 'ana', s.engine);
    const health = s.engine.managers.health;
    await health.ingest(jim, { device: { device_id: 'watch' }, samples: [hrv('j1', 40, '2026-08-24T06:00:00Z'), hrv('j2', 42, '2026-08-26T06:00:00Z')] });
    await health.ingest(ana, { device: { device_id: 'watch' }, samples: [hrv('a1', 80, '2026-08-25T06:00:00Z')] });
    const jimIngested = await snapshot(jim);
    const anaIngested = await snapshot(ana);
    await dropDaily('pghd-heartratevariabilitysdnn-', jim);
    await dropDaily('pghd-heartratevariabilitysdnn-', ana);

    await health.backfillHrvDailyRollups();
    expect(await snapshot(jim)).toEqual(jimIngested);
    expect(await snapshot(ana)).toEqual(anaIngested);
    expect(Object.keys(await snapshot(jim)).some((id) => id.endsWith('2026-08-25'))).toBe(false);
    expect(Object.keys(await snapshot(ana)).filter((id) => id.startsWith('pghd-heartratevariabilitysdnn-'))).toEqual(['pghd-heartratevariabilitysdnn-2026-08-25']);
  });

  it('does nothing on an empty samples store', async () => {
    const before = await snapshot();
    await s.engine.managers.health.backfillHrvDailyRollups();
    expect(await snapshot()).toEqual(before);
    await s.close();
    await open();
    expect(await snapshot()).toEqual(before);
  });

  it('runs at startup for samples that were stored before the upgrade', async () => {
    const health = s.engine.managers.health;
    await health.ingest(jim, { device: { device_id: 'watch' }, samples: [hrv('h1', 40, '2026-08-24T06:00:00Z')] });
    const ingested = await snapshot();
    await dropDaily('pghd-heartratevariabilitysdnn-');
    await s.close();
    await open();
    expect(await snapshot()).toEqual(ingested);
  });
});
