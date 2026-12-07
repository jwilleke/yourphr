/** An uploaded document is stored like a fetched one (yourphr#737, #776). Synthetic fixtures only. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Resource } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { SqliteFhirRepository } from '../../../SqliteFhirRepository.js';
import { bytesOf, sha1Base64 } from '../../../sync/binary.js';
import { documentBundle } from '../../../upload/documents.js';
import { syntheticPdf } from '../../../upload/__tests__/document-fixtures.js';
import { SqliteRecordsProvider } from '../SqliteRecordsProvider.js';

describe('an uploaded document is stored like a fetched one (yourphr#737, #776)', () => {
  it('keeps the bytes in resources and only a summary of them in history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upload-history-'));
    const repo = new SqliteFhirRepository({ file: join(dir, 'records.db'), key: 'unit-key', userId: 'alice', sourceId: 'uploads' });
    try {
      const pdf = Buffer.concat([syntheticPdf(), Buffer.alloc(50_000, 7)]);
      const entries = (JSON.parse(documentBundle(pdf, 'Synthetic.pdf').toString('utf8')) as { entry: { resource: Resource }[] }).entry.map((e) => e.resource);
      const records = SqliteRecordsProvider.overRepository(repo);
      const writer = records.writer('alice', 'uploads');
      for (const r of entries) expect(await writer.upsert(r)).toBe('created');
      for (const r of entries) expect(await writer.upsert(r)).toBe('unchanged'); // the same file again is already there

      const binaryId = entries[0]!.id!;
      expect(bytesOf((await records.read('alice', 'Binary', binaryId))!.resource as never).equals(pdf)).toBe(true);
      const rows = repo.db.prepare('SELECT resource_type, content FROM resource_history WHERE user_id = ? ORDER BY resource_type').all('alice') as { resource_type: string; content: string }[];
      expect(rows.map((r) => r.resource_type)).toEqual(['Binary', 'DocumentReference']);
      const binaryRow = rows[0]!;
      expect(binaryRow.content.length).toBeLessThan(600);
      expect(JSON.parse(binaryRow.content)).toMatchObject({ yourphrHistory: { dataOmitted: true, size: pdf.length, sha1: sha1Base64(pdf), source: 'uploads' } });
      expect(rows[1]!.content).toContain('Synthetic.pdf'); // the DocumentReference keeps full history
    } finally {
      repo.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
