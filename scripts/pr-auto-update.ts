// Auto-update one behind pull request branch after a push to main (yourphr#1231).
//
// Run by .github/workflows/pr-auto-update.yml with Node 24 (runs TypeScript directly).
// Picks at most ONE open, non-draft, same-repo PR targeting main that is approved,
// has no outstanding "changes requested", has no conflicts, and is behind main.
// PRs with auto-merge enabled go first, then the oldest. The branch update is made
// with PROJECT_SYNC_TOKEN so the PR's required checks re-run (updates made with the
// default GITHUB_TOKEN do not start workflow runs).
//
// Missing token, or a token without write access (401/403/404), logs a warning and
// exits 0 so the workflow never goes red over configuration.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export interface PullSummary {
  number: number;
  draft?: boolean;
  created_at: string;
  auto_merge?: unknown | null;
  base: { ref: string; repo?: { full_name?: string } | null };
  head: { sha: string; repo?: { full_name?: string } | null };
}

export interface PullDetail extends PullSummary {
  mergeable: boolean | null;
  mergeable_state: string;
}

export interface Review {
  state: string;
  user: { login: string } | null;
  submitted_at?: string | null;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

export type ApiRequest = (method: string, path: string, body?: unknown) => Promise<ApiResponse>;

export interface Options {
  repo: string;
  baseBranch?: string;
  request: ApiRequest;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  summary?: (markdown: string) => void;
  mergeabilityAttempts?: number;
  mergeabilityDelayMs?: number;
}

export interface Result {
  updated: number | null;
  reason: string;
  considered: string[];
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Open, non-draft PRs from this repository (not a fork) that target the base branch. */
export function isCandidate(pr: PullSummary, repo: string, baseBranch: string): boolean {
  if (pr.draft) return false;
  if (pr.base?.ref !== baseBranch) return false;
  const headRepo = pr.head?.repo?.full_name;
  const baseRepo = pr.base?.repo?.full_name ?? repo;
  return Boolean(headRepo) && headRepo === baseRepo;
}

/** Auto-merge enabled first, then oldest created_at. */
export function sortCandidates<T extends PullSummary>(prs: T[]): T[] {
  return [...prs].sort((a, b) => {
    const autoA = a.auto_merge != null ? 0 : 1;
    const autoB = b.auto_merge != null ? 0 : 1;
    if (autoA !== autoB) return autoA - autoB;
    return Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number;
  });
}

/**
 * Latest decisive review per reviewer. APPROVED and CHANGES_REQUESTED decide;
 * DISMISSED clears that reviewer's earlier decision; COMMENTED and PENDING are ignored.
 */
export function approvalState(reviews: Review[]): { approved: boolean; changesRequested: boolean } {
  const ordered = reviews
    .map((review, index) => ({ review, index }))
    .sort((a, b) => {
      const ta = a.review.submitted_at ? Date.parse(a.review.submitted_at) : 0;
      const tb = b.review.submitted_at ? Date.parse(b.review.submitted_at) : 0;
      return ta - tb || a.index - b.index;
    });
  const latest = new Map<string, string>();
  for (const { review } of ordered) {
    const login = review.user?.login ?? '(unknown)';
    const state = review.state?.toUpperCase();
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') latest.set(login, state);
    else if (state === 'DISMISSED') latest.delete(login);
  }
  const states = [...latest.values()];
  return {
    approved: states.includes('APPROVED'),
    changesRequested: states.includes('CHANGES_REQUESTED'),
  };
}

class PermissionError extends Error {}

async function listAll<T>(request: ApiRequest, path: string): Promise<T[]> {
  const items: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const res = await request('GET', `${path}${sep}per_page=100&page=${page}`);
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new PermissionError(`GET ${path} returned ${res.status}`);
    }
    if (res.status !== 200 || !Array.isArray(res.body)) {
      throw new Error(`GET ${path} returned ${res.status}`);
    }
    items.push(...(res.body as T[]));
    if (res.body.length < 100) return items;
  }
}

export async function run(opts: Options): Promise<Result> {
  const baseBranch = opts.baseBranch ?? 'main';
  const sleep = opts.sleep ?? defaultSleep;
  const log = opts.log ?? ((line: string) => console.log(line));
  const warn = opts.warn ?? ((line: string) => console.log(`::warning::${line}`));
  const attempts = opts.mergeabilityAttempts ?? 3;
  const delayMs = opts.mergeabilityDelayMs ?? 2000;
  const considered: string[] = [];
  const base = `/repos/${opts.repo}`;

  const finish = (updated: number | null, reason: string): Result => {
    log(reason);
    const lines = [
      '## PR branch auto-update',
      '',
      updated === null ? `No branch updated: ${reason}` : `Updated #${updated}: ${reason}`,
    ];
    if (considered.length > 0) {
      lines.push('', 'Candidates checked:', '', ...considered.map((c) => `- ${c}`));
    }
    opts.summary?.(lines.join('\n') + '\n');
    return { updated, reason, considered };
  };

  try {
    const open = await listAll<PullSummary>(
      opts.request,
      `${base}/pulls?state=open&base=${encodeURIComponent(baseBranch)}`,
    );
    const candidates = sortCandidates(open.filter((pr) => isCandidate(pr, opts.repo, baseBranch)));
    log(`${candidates.length} open, non-draft, same-repo PR(s) target ${baseBranch}.`);

    for (const candidate of candidates) {
      const n = candidate.number;
      let pr: PullDetail | null = null;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const res = await opts.request('GET', `${base}/pulls/${n}`);
        if (res.status !== 200) {
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            throw new PermissionError(`GET pulls/${n} returned ${res.status}`);
          }
          throw new Error(`GET pulls/${n} returned ${res.status}`);
        }
        pr = res.body as PullDetail;
        if (pr.mergeable !== null || attempt === attempts) break;
        await sleep(delayMs);
      }
      if (!pr) continue;

      if (pr.draft || !isCandidate(pr, opts.repo, baseBranch)) {
        considered.push(`#${n}: skipped (draft or not a same-repo PR to ${baseBranch})`);
        continue;
      }
      if (pr.mergeable !== true || pr.mergeable_state !== 'behind') {
        considered.push(
          `#${n}: skipped (mergeable=${pr.mergeable}, mergeable_state=${pr.mergeable_state})`,
        );
        continue;
      }

      const reviews = await listAll<Review>(opts.request, `${base}/pulls/${n}/reviews`);
      const approval = approvalState(reviews);
      if (!approval.approved || approval.changesRequested) {
        considered.push(
          `#${n}: skipped (approved=${approval.approved}, changes requested=${approval.changesRequested})`,
        );
        continue;
      }

      const update = await opts.request('PUT', `${base}/pulls/${n}/update-branch`, {
        expected_head_sha: pr.head.sha,
      });
      if (update.status === 202 || update.status === 200) {
        considered.push(`#${n}: updated`);
        return finish(n, `branch updated with ${baseBranch}; its checks will re-run.`);
      }
      if (update.status === 401 || update.status === 403 || update.status === 404) {
        throw new PermissionError(`PUT pulls/${n}/update-branch returned ${update.status}`);
      }
      if (update.status === 422) {
        // Head moved since we read it, or the branch now conflicts. Leave it for the next run.
        considered.push(`#${n}: not updated (422: head changed or conflict)`);
        return finish(null, `#${n} could not be updated (422: head changed or conflict); will retry on the next run.`);
      }
      throw new Error(`PUT pulls/${n}/update-branch returned ${update.status}`);
    }

    return finish(null, 'no approved PR is behind ' + baseBranch + ' and free of conflicts.');
  } catch (err) {
    if (err instanceof PermissionError) {
      warn(
        `PROJECT_SYNC_TOKEN could not update PR branches (${err.message}). It needs repo scope, or Contents: write and Pull requests: write. Skipping.`,
      );
      return finish(null, 'PROJECT_SYNC_TOKEN lacks permission; skipped.');
    }
    throw err;
  }
}

export function githubRequest(token: string, apiUrl = 'https://api.github.com'): ApiRequest {
  return async (method, path, body) => {
    const res = await fetch(apiUrl + path, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'yourphr-pr-auto-update',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  };
}

async function main(): Promise<void> {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  const summary = summaryPath
    ? (markdown: string) => appendFileSync(summaryPath, markdown)
    : undefined;
  const token = (process.env.PROJECT_SYNC_TOKEN ?? '').trim();
  if (!token) {
    console.log('::warning::PROJECT_SYNC_TOKEN is not set; skipping PR branch auto-update');
    summary?.('## PR branch auto-update\n\nSkipped: PROJECT_SYNC_TOKEN is not set.\n');
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set');
  await run({
    repo,
    baseBranch: process.env.BASE_BRANCH || 'main',
    request: githubRequest(token, process.env.GITHUB_API_URL || 'https://api.github.com'),
    summary,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
