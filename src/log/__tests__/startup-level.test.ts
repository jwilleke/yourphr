/**
 * yourphr.log.level sets the application log level at start (YOURPHR_LOG_LEVEL). The deployment
 * guide documented a `log.level` key, but nothing read it: the level could only be changed through
 * Admin -> Logs, and a restart put it back to info.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openStores } from '../../app.js';
import { appLog } from '../index.js';
import { TEST_DATABASE_KEY } from '../../app/managers/__tests__/testDatabaseKey.js';

async function startWith(env: Record<string, string>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'log-level-'));
  const s = await openStores(dir, { YOURPHR_DATABASE_ENCRYPTION_KEY: TEST_DATABASE_KEY, ...env });
  try {
    return appLog.currentLevel();
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the log level at start (yourphr.log.level)', () => {
  afterEach(() => { appLog.setLevel('info'); });

  it('is info by default, and what YOURPHR_LOG_LEVEL says when set', async () => {
    expect(await startWith({})).toBe('info');
    expect(await startWith({ YOURPHR_LOG_LEVEL: 'debug' })).toBe('debug');
    expect(await startWith({ YOURPHR_LOG_LEVEL: 'WARN' })).toBe('warn');
  });

  it('stays at info, with a warning, for a level it does not know', async () => {
    expect(await startWith({ YOURPHR_LOG_LEVEL: 'verbose' })).toBe('info');
    expect(appLog.recent().some((l) => l.includes('log level: invalid log level "verbose"'))).toBe(true);
  });
});
