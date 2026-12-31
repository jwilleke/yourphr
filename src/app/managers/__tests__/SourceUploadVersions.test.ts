import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openStores } from '../../../app.js';
import { ApiContext } from '../../../framework/ApiContext.js';

describe('re-uploading a FHIR bundle (yourphr#252)', () => {
  it('keeps the newer record when an older bundle is uploaded again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reupload-versions-'));
    const stores = await openStores(dir, {});
    try {
      const ctx = ApiContext.system('test', 'alice', stores.engine);
      const bundle = (text: string, lastUpdated: string) => Buffer.from(JSON.stringify({
        resourceType: 'Bundle',
        entry: [
          { resource: { resourceType: 'Patient', id: 'p-1' } },
          { resource: { resourceType: 'Condition', id: 'c-1', code: { text }, meta: { lastUpdated } } },
        ],
      }));
      const newer = bundle('Newer synthetic condition', '2024-02-01T00:00:00Z');
      expect((await stores.sources.importUpload(ctx, { filename: 'new.json', bytes: newer })).data)
        .toMatchObject({ created: 2, updated: 0 });
      expect((await stores.sources.importUpload(ctx, { filename: 'same.json', bytes: newer })).data)
        .toMatchObject({ created: 0, updated: 0, unchanged: 2 });
      expect((await stores.sources.importUpload(ctx, {
        filename: 'old.json', bytes: bundle('Older synthetic condition', '2024-01-01T00:00:00Z'),
      })).data).toMatchObject({ created: 0, updated: 0, unchanged: 1, stale: 1 });

      const list = await stores.records.list(ctx, 'Condition');
      expect(JSON.stringify(list)).toContain('Newer synthetic condition');
      expect(JSON.stringify(list)).not.toContain('Older synthetic condition');
    } finally {
      await stores.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
