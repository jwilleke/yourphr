// Unit tests for scripts/pr-auto-update.ts (yourphr#1231), against a fake GitHub API.

import { describe, expect, test } from 'vitest';
import {
  approvalState,
  isCandidate,
  run,
  sortCandidates,
  type ApiRequest,
  type PullDetail,
  type Review,
} from '../pr-auto-update.js';

const REPO = 'jwilleke/yourphr';

function pr(number: number, over: Partial<PullDetail> = {}): PullDetail {
  return {
    number,
    draft: false,
    created_at: `2026-12-${String(number).padStart(2, '0')}T00:00:00Z`,
    auto_merge: null,
    base: { ref: 'main', repo: { full_name: REPO } },
    head: { sha: `sha${number}`, repo: { full_name: REPO } },
    mergeable: true,
    mergeable_state: 'behind',
    ...over,
  };
}

const approved: Review[] = [{ state: 'APPROVED', user: { login: 'cwillecke' }, submitted_at: '2026-12-01T00:00:00Z' }];

interface FakeOptions {
  pulls: PullDetail[];
  details?: Record<number, PullDetail[]>;
  reviews?: Record<number, Review[]>;
  updateStatus?: number;
  listStatus?: number;
}

function fakeApi(opts: FakeOptions) {
  const calls: string[] = [];
  const detailCalls: Record<number, number> = {};
  const request: ApiRequest = async (method, path, body) => {
    calls.push(`${method} ${path}${body ? ' ' + JSON.stringify(body) : ''}`);
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/pulls?`)) {
      if (opts.listStatus) return { status: opts.listStatus, body: {} };
      return { status: 200, body: opts.pulls };
    }
    const reviews = path.match(/\/pulls\/(\d+)\/reviews/);
    if (method === 'GET' && reviews) {
      return { status: 200, body: opts.reviews?.[Number(reviews[1])] ?? approved };
    }
    const detail = path.match(/\/pulls\/(\d+)$/);
    if (method === 'GET' && detail) {
      const n = Number(detail[1]);
      const seq = opts.details?.[n];
      const i = detailCalls[n] ?? 0;
      detailCalls[n] = i + 1;
      const found = seq ? seq[Math.min(i, seq.length - 1)] : opts.pulls.find((p) => p.number === n);
      return found ? { status: 200, body: found } : { status: 404, body: {} };
    }
    if (method === 'PUT' && /\/update-branch$/.test(path)) {
      return { status: opts.updateStatus ?? 202, body: {} };
    }
    return { status: 500, body: {} };
  };
  return { request, calls, updates: () => calls.filter((c) => c.startsWith('PUT')) };
}

async function exec(api: ReturnType<typeof fakeApi>) {
  const warnings: string[] = [];
  const summaries: string[] = [];
  const result = await run({
    repo: REPO,
    request: api.request,
    sleep: async () => {},
    log: () => {},
    warn: (line) => warnings.push(line),
    summary: (md) => summaries.push(md),
  });
  return { result, warnings, summaries };
}

describe('isCandidate', () => {
  test('accepts open same-repo PR to main', () => {
    expect(isCandidate(pr(1), REPO, 'main')).toBe(true);
  });
  test('skips drafts, other bases, and forks', () => {
    expect(isCandidate(pr(1, { draft: true }), REPO, 'main')).toBe(false);
    expect(isCandidate(pr(1, { base: { ref: 'release', repo: { full_name: REPO } } }), REPO, 'main')).toBe(false);
    expect(isCandidate(pr(1, { head: { sha: 'x', repo: { full_name: 'someone/yourphr' } } }), REPO, 'main')).toBe(false);
    expect(isCandidate(pr(1, { head: { sha: 'x', repo: null } }), REPO, 'main')).toBe(false);
  });
});

describe('sortCandidates', () => {
  test('auto-merge first, then oldest', () => {
    const sorted = sortCandidates([
      pr(5),
      pr(3),
      pr(9, { auto_merge: { enabled_by: {} } }),
      pr(7, { auto_merge: { enabled_by: {} } }),
    ]);
    expect(sorted.map((p) => p.number)).toEqual([7, 9, 3, 5]);
  });
});

describe('approvalState', () => {
  const r = (login: string, state: string, day: number): Review => ({
    state,
    user: { login },
    submitted_at: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`,
  });
  test('requires at least one approval', () => {
    expect(approvalState([])).toEqual({ approved: false, changesRequested: false });
    expect(approvalState([r('a', 'COMMENTED', 1)])).toEqual({ approved: false, changesRequested: false });
  });
  test('latest decisive review per reviewer wins; comments do not override', () => {
    expect(approvalState([r('a', 'CHANGES_REQUESTED', 1), r('a', 'APPROVED', 2), r('a', 'COMMENTED', 3)])).toEqual({
      approved: true,
      changesRequested: false,
    });
    expect(approvalState([r('a', 'APPROVED', 1), r('a', 'CHANGES_REQUESTED', 2)])).toEqual({
      approved: false,
      changesRequested: true,
    });
  });
  test('changes requested by another reviewer blocks', () => {
    expect(approvalState([r('a', 'APPROVED', 1), r('b', 'CHANGES_REQUESTED', 2)])).toEqual({
      approved: true,
      changesRequested: true,
    });
  });
  test('a dismissed approval no longer counts', () => {
    expect(approvalState([r('a', 'DISMISSED', 1)])).toEqual({ approved: false, changesRequested: false });
  });
});

describe('run', () => {
  test('updates one PR, preferring auto-merge, with expected_head_sha', async () => {
    const api = fakeApi({ pulls: [pr(2), pr(4, { auto_merge: {} }), pr(3)] });
    const { result, summaries } = await exec(api);
    expect(result.updated).toBe(4);
    expect(api.updates()).toEqual([
      `PUT /repos/${REPO}/pulls/4/update-branch {"expected_head_sha":"sha4"}`,
    ]);
    expect(summaries.join('')).toContain('Updated #4');
  });

  test('skips drafts and forks, and PRs that are not behind or not approved', async () => {
    const api = fakeApi({
      pulls: [
        pr(1, { draft: true }),
        pr(2, { head: { sha: 'f', repo: { full_name: 'fork/yourphr' } } }),
        pr(3, { mergeable_state: 'clean' }),
        pr(4, { mergeable: false, mergeable_state: 'dirty' }),
        pr(5),
        pr(6),
      ],
      reviews: { 5: [{ state: 'CHANGES_REQUESTED', user: { login: 'x' } }] },
    });
    const { result } = await exec(api);
    expect(result.updated).toBe(6);
    expect(api.updates()).toHaveLength(1);
    expect(result.considered.some((c) => c.startsWith('#3: skipped'))).toBe(true);
    expect(result.considered.some((c) => c.startsWith('#5: skipped'))).toBe(true);
  });

  test('retries while mergeability is unknown', async () => {
    const api = fakeApi({
      pulls: [pr(1)],
      details: { 1: [pr(1, { mergeable: null, mergeable_state: 'unknown' }), pr(1)] },
    });
    const { result } = await exec(api);
    expect(result.updated).toBe(1);
    expect(api.calls.filter((c) => c === `GET /repos/${REPO}/pulls/1`)).toHaveLength(2);
  });

  test('gives up on unknown mergeability after 3 attempts', async () => {
    const unknown = pr(1, { mergeable: null, mergeable_state: 'unknown' });
    const api = fakeApi({ pulls: [pr(1)], details: { 1: [unknown] } });
    const { result } = await exec(api);
    expect(result.updated).toBeNull();
    expect(api.calls.filter((c) => c === `GET /repos/${REPO}/pulls/1`)).toHaveLength(3);
  });

  test.each([401, 403, 404])('HTTP %i warns and does not fail', async (status) => {
    const api = fakeApi({ pulls: [pr(1)], updateStatus: status });
    const { result, warnings } = await exec(api);
    expect(result.updated).toBeNull();
    expect(warnings.join(' ')).toContain('PROJECT_SYNC_TOKEN');
  });

  test('403 on listing warns and does not fail', async () => {
    const api = fakeApi({ pulls: [], listStatus: 403 });
    const { warnings } = await exec(api);
    expect(warnings).toHaveLength(1);
  });

  test('422 is handled without failing and without updating another PR', async () => {
    const api = fakeApi({ pulls: [pr(1), pr(2)], updateStatus: 422 });
    const { result } = await exec(api);
    expect(result.updated).toBeNull();
    expect(result.reason).toContain('422');
    expect(api.updates()).toHaveLength(1);
  });

  test('unexpected errors fail the run', async () => {
    const api = fakeApi({ pulls: [pr(1)], updateStatus: 500 });
    await expect(exec(api)).rejects.toThrow('500');
  });
});
