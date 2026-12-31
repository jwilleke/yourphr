import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Resource } from '@medplum/fhirtypes';
import { SqliteFhirRepository } from '../../../SqliteFhirRepository.js';
import { SqliteRecordsProvider } from '../SqliteRecordsProvider.js';
import { emptySyncReport, storeEntries } from '../../../sync/index.js';

let dir: string;
let repo: SqliteFhirRepository;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'source-versions-'));
  repo = new SqliteFhirRepository({ file: join(dir, 'records.db'), userId: 'alice', sourceId: 'source-1' });
});
afterEach(() => {
  repo.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const condition = (text: string, meta?: Record<string, string>, extra: Record<string, unknown> = {}): Resource =>
  ({ resourceType: 'Condition', id: 'c1', code: { text }, ...(meta ? { meta } : {}), ...extra } as unknown as Resource);

function current() {
  return repo.db.prepare(
    "SELECT * FROM resources WHERE resource_type = 'Condition' AND id = 'c1' AND user_id = 'alice'"
  ).get() as Record<string, any>;
}
function history(): number {
  return (repo.db.prepare("SELECT COUNT(*) AS n FROM resource_history WHERE resource_type = 'Condition' AND id = 'c1'").get() as { n: number }).n;
}
const text = () => JSON.parse(current().content).code.text;

describe('provider version signals on import (yourphr#252)', () => {
  it('keeps the provider metadata apart from the local version', async () => {
    await repo.upsertIfChanged(condition('Synthetic', { versionId: 'provider-1', lastUpdated: '2024-01-02T03:04:05Z' }));
    expect(current()).toMatchObject({ source_version_id: 'provider-1', source_last_updated: '2024-01-02T03:04:05Z' });
    expect(JSON.parse(current().content).meta.versionId).not.toBe('provider-1');
  });

  it('applies newer copies, skips identical copies and refuses older copies', async () => {
    const first = condition('First', { lastUpdated: '2024-01-02T00:00:00Z' });
    expect((await repo.upsertIfChanged(first)).changed).toBe(true);
    expect((await repo.upsertIfChanged(first)).changed).toBe(false);
    expect(history()).toBe(1);

    const newer = condition('Second', { lastUpdated: '2024-01-03T00:00:00Z' });
    expect((await repo.upsertIfChanged(newer)).changed).toBe(true);
    expect(text()).toBe('Second');

    const stale = condition('Old', { lastUpdated: '2024-01-02T00:00:00Z' });
    const result = await repo.upsertIfChanged(stale);
    expect(result.changed).toBe(false);
    expect(result.stale).toBe(true);
    expect(text()).toBe('Second');
    expect(current().source_last_updated).toBe('2024-01-03T00:00:00Z');
    expect(history()).toBe(2);
  });

  it('uses versionId, while refusing an older timestamped copy that also has a versionId', async () => {
    await repo.upsertIfChanged(condition('One', { versionId: '1', lastUpdated: '2024-01-01T00:00:00Z' }));
    expect((await repo.upsertIfChanged(condition('Reordered', { versionId: '1', lastUpdated: '2024-01-01T00:00:00Z' }))).changed).toBe(false);
    expect(text()).toBe('One');
    expect((await repo.upsertIfChanged(condition('Two', { versionId: '2', lastUpdated: '2024-01-02T00:00:00Z' }))).changed).toBe(true);
    expect((await repo.upsertIfChanged(condition('Old', { versionId: '1', lastUpdated: '2024-01-01T00:00:00Z' }))).stale).toBe(true);
    expect(text()).toBe('Two');
    expect(history()).toBe(2);
  });

  it('compares content of records without version signals, ignoring the order of object lists', async () => {
    const a = { use: 'official', family: 'Synthetic' };
    const b = { use: 'nickname', family: 'Alias' };
    const patient = (name: unknown[], extra: Record<string, unknown> = {}) =>
      ({ resourceType: 'Patient', id: 'p1', name, ...extra } as unknown as Resource);
    await repo.upsertIfChanged(patient([a, b]));
    expect((await repo.upsertIfChanged(patient([b, a], { text: { status: 'generated', div: '<div>Synthetic</div>' } }))).changed).toBe(false);
    expect((await repo.upsertIfChanged(patient([a]))).changed).toBe(true);

    const first = condition('A', undefined, { note: ['one', 'two'] });
    await repo.upsertIfChanged(first);
    expect((await repo.upsertIfChanged(condition('A', undefined, { note: ['two', 'one'] }))).changed).toBe(true);
  });

  it('keeps the previous fallback when one copy has no version signal', async () => {
    await repo.upsertIfChanged(condition('Versioned', { versionId: '2', lastUpdated: '2024-01-02T00:00:00Z' }));
    expect((await repo.upsertIfChanged(condition('No metadata'))).changed).toBe(true);
    expect(text()).toBe('No metadata');
    expect(current()).toMatchObject({ source_version_id: null, source_last_updated: null });
  });

  it('learns provider metadata from an identical copy of a legacy record without adding history', async () => {
    await repo.upsertIfChanged(condition('Legacy'));
    expect((await repo.upsertIfChanged(condition('Legacy', { versionId: '5', lastUpdated: '2024-05-01T00:00:00Z' }))).changed).toBe(false);
    expect(current()).toMatchObject({ source_version_id: '5', source_last_updated: '2024-05-01T00:00:00Z' });
    expect(history()).toBe(1);
    expect((await repo.upsertIfChanged(condition('Older', { versionId: '4', lastUpdated: '2024-04-01T00:00:00Z' }))).stale).toBe(true);
  });

  it('still refuses another source and restores a deleted record', async () => {
    await repo.upsertIfChanged(condition('One', { versionId: '1' }));
    repo.sourceId = 'source-2';
    await expect(repo.upsertIfChanged(condition('One', { versionId: '1' }))).rejects.toThrow('collision');
    repo.sourceId = 'source-1';
    repo.db.prepare("UPDATE resources SET deleted = 1 WHERE resource_type = 'Condition' AND id = 'c1'").run();
    expect((await repo.upsertIfChanged(condition('One', { versionId: '1' }))).changed).toBe(true);
  });

  it('counts stale copies in the sync report', async () => {
    const provider = SqliteRecordsProvider.overRepository(repo);
    const writer = provider.writer('alice', 'source-1');
    const report = emptySyncReport();
    await storeEntries([
      { resource: condition('Two', { lastUpdated: '2024-01-02T00:00:00Z' }) },
      { resource: condition('One', { lastUpdated: '2024-01-01T00:00:00Z' }) },
    ], writer, report, new Set());
    expect(report).toMatchObject({ received: 2, created: 1, updated: 0, stale: 1 });
    expect(text()).toBe('Two');
  });

  it('adds the provider columns to an existing database', () => {
    const file = repo.file;
    repo.db.exec('ALTER TABLE resources DROP COLUMN source_version_id; ALTER TABLE resources DROP COLUMN source_last_updated;');
    repo.db.close();
    repo = new SqliteFhirRepository({ file, userId: 'alice', sourceId: 'source-1' });
    const columns = repo.db.prepare("SELECT name FROM pragma_table_info('resources')").all() as { name: string }[];
    expect(columns.map((c) => c.name)).toEqual(expect.arrayContaining(['source_version_id', 'source_last_updated']));
  });
  it('remembers a new provider version without adding history when only the order of objects changed', async () => {
    const a = { coding: [{ code: 'a' }, { code: 'b' }] };
    const b = { coding: [{ code: 'b' }, { code: 'a' }] };
    await repo.upsertIfChanged(condition('Synthetic', { versionId: '1' }, { code: { text: 'Synthetic', ...a } }));
    const second = await repo.upsertIfChanged(condition('Synthetic', { versionId: '2' }, { code: { text: 'Synthetic', ...b } }));
    expect(second.changed).toBe(false);
    expect(history()).toBe(1);
    expect(current()).toMatchObject({ source_version_id: '2' });
    const third = await repo.upsertIfChanged(condition('Changed', { versionId: '3' }));
    expect(third.changed).toBe(true);
    expect(history()).toBe(2);
  });

});
