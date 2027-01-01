<!-- KIT:START v2.0.0-20-g8c7ae48 — managed by mjs-project-template; edit below the KIT:END marker -->
## Agent Kit Protocols

This section is __managed by the kit__ (`install-kit.sh`) — it is identical across repos. Put repo-specific context __below the `KIT:END` marker__; do not edit here.

The heading above names the kit on purpose. It used to read `Agent Context & Protocols`, which is the
same wording a repo naturally picks for its own agent section below `KIT:END` — two identical `##`
headings in one file, and `markdownlint` MD024 fails on it. The kit owns one heading string in every
repo that installs it, so that string says whose it is.

### Don't Repeat Yourself

Three parts of one rule. All fire before you write anything.

- __Knowledge: one representation.__ Every fact — a rule, a decision, a version, a list — has exactly one authoritative home. Point at it; never restate it. A second copy is not redundancy, it is a future contradiction: the copies drift, and nothing tells you which one is current. Before writing a fact down, find where it already lives. If it lives in two places already, that is a defect worth fixing, not a pattern to follow.
- __Work: check it is not already done.__ Before starting, read the board's In Progress column and the latest `▶ Resume here` comment on each card, recent `git log`, and the related GitHub issue. Repeating finished work is the most common avoidable mistake.
- __Reuse: check the platform first.__ If this repo builds on a platform (for example an ngdpbase addon), search the platform's code for the feature before writing it — managers, helpers, config, routes, UI pieces. If it exists, use it. If it almost fits, extend it in the platform, not here. If it is missing and other addons would need it too, __open a P1 issue on the platform repo__ and link it, rather than building a private copy in the addon. Recreating platform code in an addon is a DRY defect.

The long form is the operator's __Do NOT Repeat Yourself (DRY)__ page. It lives on a private wiki, so it is named here, not linked. It is not copied here on purpose — copying it would be the very defect this protocol names. The kit owns this paragraph; the page owns the rest.

### Session continuity

- Before starting, read the issues labelled `in-progress` (the board's In Progress column) and the latest `▶ Resume here` comment on each, plus recent `git log`. That is where the last session left off, on any machine — repeating finished work is the most common avoidable mistake.
- Commit a chunk of work with `/session-commit`: commits code, appends a journal entry to `private/project_log.md` (the log is never committed).
- Run `/pstatus` often (after every `/session-commit`): it ranks open work in chat, links the board, and recommends the next step. It writes no file.
- End a session with `/wrap`: commits anything outstanding, comments a `▶ Resume here` pointer on each issue left `in-progress`, and reports whether it is safe to shut down the editor.
- __Picking work:__ review the other agent's pull requests that are waiting on a review before starting new issue work. Skip an issue while any of its native `blocked_by` dependencies is open. Take issues that block other open work first, then `P0`, `P1`, `P2`, oldest first within each. Skip items waiting on someone else (`need-manager`, `needs-verify`, `blocked`, `deferred`) and `in-progress` work another agent holds, unless its newest comment is a `▶ Resume here` handoff. When nothing is left, stop: do not invent work. What needs the operator (Jim) goes on the issue as a comment plus `need-manager`; there is no separate log file.

### Priorities — GitHub labels are the source of truth

Priority labels are mutually exclusive and mean:

- `P0` — __Broken. Stop all work and fix it.__ (production down / blocked / security breach)
- `P1` — __Delivers value to the mission.__
- `P2` — __Nice to have.__
- No priority label — a defect to fix, not a state. There is no label for it.

__Every issue is created with exactly one priority label__ (`P0`, `P1` or `P2`). Never open an issue
without one, and give an existing issue that lacks one its priority as soon as you touch it. Label
spelling differs by repo, so check the repo's labels case-insensitively (`gh label list`) and use its
exact spelling, for example `P1` in one repo and `p1` in another.

State labels say why an issue is not being worked right now. At most one per issue, kept alongside its priority; none means ready to work:

- `in-progress` — an agent is working on it. Set it on start, clear it on stop.
- `need-manager` — only the operator (Jim) can do the next step, including answering a question. The responsible agent stays the assignee. Comment what Jim needs to do. Never put `need-manager` on a kit-sync PR; review it and let the assignee merge it.
- `needs-verify` — done, but needs a check a PR review cannot cover, such as a live run.
- `blocked` — waiting on an outside party; comment what is needed and from whom.
- `deferred` — consciously postponed.

Then:

- Security comes first. Scanner alerts (Dependabot / code-scanning / GitGuardian / the ecosystem audit, e.g. `npm audit`) become issues labeled `security` + a graded priority: critical/high → `P0`, medium → `P1`, low → `P2`.
- Test credentials are generated at run time (e.g. `randomUUID()`), never written as literals, and no real secret is committed anywhere, tests and fixtures included. `.gitguardian.yaml` ignores test paths on that basis; gitleaks (`secret-scan.yml`) still scans them.
- The board is the backlog view. It is built from the labels, so keep the labels right; there is no `TODO.md` or other committed copy of the backlog. Board mechanics are in [docs/workflow.md](https://github.com/jwilleke/mjs-project-template/blob/master/docs/workflow.md).
- Kit files are overwritten wholesale on every sync — `.claude/commands/*.md`, `utility/sync-labels.sh`, `.markdownlint-cli2.jsonc`. Never add a rule to one of them: it is destroyed at the next sync (the installer now warns, but the rule still goes). A __generic__ rule belongs upstream in [mjs-project-template](https://github.com/jwilleke/mjs-project-template) so every repo gets it. A __repo-specific__ note about a command — a package manager the kit does not name, a scanner only this repo has — goes in `.claude/commands/<command>.local.md`, which the kit never writes, reads, or deletes. Read that file, if present, as part of the command; commit it, so it travels with the repo.

### Working agreement

- Think before coding: state assumptions, surface trade-offs, ask when scope is ambiguous.
- Simplicity first: the minimum that solves the problem; nothing speculative.
- Use Conventional Commits for messages.
- Issue decomposition — NEVER put "Steps", "Phases", or numbered sequences inside a single GitHub issue. Break each step into its own issue and link them with native GitHub issue relationships (see below): parent / sub-issue for hierarchy, `blocked_by` for dependencies. Example: a 3-phase migration = 3 issues chained with native `blocked_by` links, not one issue with Phase headings.
- Issue/PR links — Never use a bare `#N` reference alone. Always pair it with the full GitHub URL: `[#333](https://github.com/owner/repo/issues/333)`. This applies in commit messages, PR descriptions, comments, and any agent output. Use `/issues/N` for issues and `/pull/N` for PRs.
- When stuck — never stop to ask. Set the state label (`need-manager` or `blocked`), comment what is needed, and move to the next issue.
- Workflow — labels, board columns, who acts next, and verification are in [docs/workflow.md](https://github.com/jwilleke/mjs-project-template/blob/master/docs/workflow.md). The rules below are the ones an agent acts on; the doc has the rest.
- Operator first — changes to architecture (anything that would change the repo's `ARCHITECTURE.md`; without one, the [fallback list](https://github.com/jwilleke/mjs-project-template/blob/master/docs/workflow.md#questions-before-code)), security, or auth need the operator's answer before work starts: post the plan and questions, set `need-manager`, move on.
- Peer verification — where a second agent account reviews the repo's work (every repo on project 5 or 6), work lands through a PR that the account other than the author reviews; the other agent approves, and the assignee merges once that approval is in and the required checks are green. The reviewer approves only and does not merge. An agent never approves its own PR. Before review, the author comments how to verify: what changed, the commands run and their output, what to check.
- Assignees and reviewers — in the repos we work with (the repos configured in gh-radar):
  - Every open issue and pull request has an assignee. When a pull request needs an approval, its Reviewers field is filled in. The assignee is typically never the reviewer. `jwilleke` is never an assignee or a reviewer.
  - Pull requests: the author is normally the assignee, and the other agent (`guswillecke` or `cwillecke`) is requested as reviewer. The assignee merges once the reviewer has approved and the required checks are green. The reviewer approves only and does not merge; this replaces the older 2026-12-18 rule that the reviewer approves and merges. A draft gets its assignee when it opens and its reviewer when it is marked ready.
  - A pull request opened by `jwilleke` or by a bot (Dependabot, kit sync): the assignee is the agent who looks after that repo, the reviewer is the other agent, and the assignee merges.
  - Issues: the assignee is the agent who looks after the repo. An issue already assigned to an agent keeps that agent. phr add-on issues go to `guswillecke` in any repo.
  - The agent who looks after a repo is whichever of `guswillecke` or `cwillecke` Jim made responsible for it.
  - When only the operator (Jim) can do the next step, the responsible agent stays the assignee and the item gets the label `need-manager`. Comment what Jim needs to do.
- Closing issues — __Always remove the state label when closing__ an issue or PR (`gh issue edit N --remove-label needs-verify`, or whichever it carries, before or with the close). Closed items must not keep one, or the label stops meaning what it says and the queue it drives can no longer be trusted.
- Commits — always use the `/session-commit` skill. Never run a bare `git commit` directly. `/session-commit` enforces the session log update, conventional commit format, and co-author trailer.
- Direct commits only without a peer — in a repo with one agent, commit to the default branch; do not open a pull request unless someone other than you will actually look at it before it lands. Repos with a peer agent use Peer verification instead. On a single-maintainer repo a self-opened, self-merged PR reviews nothing: it just splits one explanation across a commit message and a near-identical PR body. Put the reasoning in the commit message. A change touching a "risky" path, closing an issue, or feeling significant is __not__ a reason to open one — CI runs on `push` as well as `pull_request`, so a direct commit is still tested. Where a PR does exist, its body points at the commit message rather than restating it.

### GitHub relationships — native links, not body text

Every parent/child hierarchy and every dependency, for issues and for pull requests, is recorded as a
__native GitHub relationship__: Parent / Sub-issue, `blocked_by` / `blocking`, and a pull request's
closing link to its issue. Never rely on body text alone (`Blocked by #N`, `Depends on #N`,
`Refs #N`, a checklist of `#N`): boards and agents query the native graph and miss prose mentions.
A body mention may add context, but it never replaces the native link.

- Attach every child of an epic or parent as a real sub-issue.
- Record every dependency as a native `blocked_by` link on the blocked issue.
- An epic is blocked by each of its required sub-issues, so it cannot be treated as ready while a
  child is open.
- Link a pull request to the issue it finishes with a closing keyword in its body (`Closes #N`,
  `Fixes #N`), which GitHub records as the native closing link. `Refs #N` is only a mention.
- When a pull request does part of a larger issue or epic, open an issue for that part, attach it as a
  native sub-issue of the larger issue, and have the pull request close the sub-issue (`Closes #N`)
  rather than only mentioning the parent with `Refs #N`.
- If a native link cannot be created, report the issue setup as __incomplete__; do not fall back to
  body text.

GitHub MCP servers do not expose these endpoints, so use `gh api`. The numeric `id` is not the
issue number.

```bash
# numeric id of issue <n> (not its number)
gh api repos/<owner>/<repo>/issues/<n> --jq .id

# issue <n> is blocked by the issue whose numeric id is <blocker_numeric_id>
gh api -X POST repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by -F issue_id=<blocker_numeric_id>

# attach a child to its parent / epic
gh api -X POST repos/<owner>/<repo>/issues/<parent_n>/sub_issues -F sub_issue_id=<child_numeric_id>

# list the issues that block <n>; skip <n> while any of them is still open
gh api repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by
```

### Worktrees and temp files

- A worktree goes in `<repo>/.worktrees/<issue-number>`, never in a sibling folder. List `.worktrees/` in the repo's `.git/info/exclude` so it is never committed.
- Scratch files go in `/tmp/<issue-number>/`, never beside the live files.
- Remove both in the same turn the work ends (PR merged or closed, check done): `git worktree remove .worktrees/<issue-number>`, then `git worktree prune`, then delete the scratch folder.
- A backup, safety copy or verify copy is written to the backup folder or `/tmp`, and the issue or PR that makes it states how and when it is removed.
- Before deleting a worktree you did not just create, check `git status --porcelain`, commits no remote has (`git log --oneline HEAD --not --remotes`) and an open PR on its branch. Delete only one with none of them.

### Markdown conventions

__Read `.markdownlint-cli2.jsonc` before writing markdown.__ It is the control file — rules, globs
and ignores in one place, read by the editor, the CLI, CI and you, and identical in every repo the
kit installs into. Do not rely on a summary: this section deliberately does not restate the rules,
because a second copy drifts from the first the moment someone changes one.

Most markdown here is written by agents, so these are writing rules, not review rules — conform on
the first draft rather than relying on `--fix`. There is no exemption mechanism and none is wanted;
a disabled check is a check nobody revisits. Verify with `npm run lint:md`, or `npx markdownlint-cli2`
where there is no `package.json`.

Only committed files are linted: anything `.gitignore`d is generated or vendored, so its source is
linted instead.
<!-- KIT:END -->

## TypeScript stack: DEFAULT TO ngdpbase

__Before any work on the TypeScript stack, read [`architecture-principles-typescript.md`](https://github.com/jwilleke/ngdpbase/blob/master/docs/planning/architecture-principles-typescript.md).__ It lives in __ngdpbase__, not here — it is the baseline `src/framework/` is extracted from, so it sits beside the code it describes rather than in one consumer. It is the guiding document, and its first section is the rule that matters most:

- __Default to `/Volumes/hd2A/workspaces/github/ngdpbase`__ — the code, not its docs. It is checked out locally. When this stack needs a mechanism ngdpbase already has, take ngdpbase's shape as it is built, even where something else looks tidier.
- __Improvements are FILED, not built in flight.__ A better idea found mid-implementation becomes an issue against the adopted shape, never a structure invented on the spot.
- __A divergence is legitimate only if that document names it.__ The test before writing code: *does the document name this divergence, or am I about to create one?*
- __Nothing says "spike".__ That word was scaffolding for the transition, never the product. This stack becomes YourPHR; the Go stack goes silent.
- __Working with ngdpbase core__ — who decides what between this add-on and core, and how to ask: [ngdpbase add-ons guide § Working with core](https://github.com/jwilleke/ngdpbase/blob/master/docs/guides/addons-developer-guide.md#working-with-core).
- __Direction lives in [`docs/planning/ngdp-move.md`](docs/planning/ngdp-move.md)__ — the lead document for YourPHR relative to ngdpbase: direction, constraints, decisions, plan and blockers. Read it before work that touches the ngdpbase relationship. Other documents and issues link to it rather than restate it, and a changed decision changes there first.

## Project Context

Standing decisions: [docs/standing-decisions.md](docs/standing-decisions.md). Product and deployment decisions, each with its date.


Repo-specific brief for agents. The kit-managed protocol is __above__ `KIT:END`; everything below is owned by this repo and is the single source of truth for product context. Claude Code loads [`CLAUDE.md`](CLAUDE.md), which is a short pointer here.

### What this is

__Mission: Your medical records, immediately and in your hands — for free.__ (Fulfilling the 21st Century Cures Act, 2016. See [issue #15](https://github.com/jwilleke/yourphr/issues/15) / `private/goals.md`.) Prioritize work that advances immediate, complete patient access to records.

__YourPHR__ is a self-hosted personal/family electronic medical record viewer — a community continuation of Fasten OnPrem. It imports FHIR R4 bundles (manual upload or provider SMART sync) and displays them. A __TypeScript backend__ (`src/`, Node 24, SQLite via better-sqlite3-multiple-ciphers) serves a JSON API and the compiled __Angular 22 frontend__, both built from this repository into one image.

__The Go stack is gone.__ It served the product to v2.10.3 and was deleted on 2026-08-27 ([#677](https://github.com/jwilleke/yourphr/issues/677)) once both instances ran TypeScript. Its history is preserved by the `v1.0.0`…`v2.10.3` tags and the frozen image `ghcr.io/jwilleke/yourphr-go:2.10.3`. The ONLY Go left in the tree is `relay/` — a pure-stdlib SMART store-and-poll OAuth relay with no dependencies, kept because it is deployed and has no TypeScript replacement. Documents under `docs/planning/` and `docs/EHR-vendors/` that describe Go internals are history; read them as such.

__YourPHR is a standalone, community-maintained continuation__ of `fastenhealth/fasten-onprem` (original by Jason Kulatunga / @AnalogJ and Alex Szilagyi, GPL v3 — attribution retained). It carries the project forward as a fully open-source build after upstream's hosted sync relay (Lighthouse) moved into the commercial Fasten Connect product (breaking OSS provider sync), and is going standalone (see [EPIC #2](https://github.com/jwilleke/yourphr/issues/2)). Near-term focus: improve display compatibility with __non-US-Core FHIR R4 exports__, specifically Veradigm/FollowMyHealth patient portal data. See [`docs/Roadmap.md`](docs/Roadmap.md) and [`README.md`](README.md). When fixing display issues, prefer fallbacks for missing US-Core fields (e.g. `class.code` when `type[]` is absent) rather than assuming strict US-Core conformance.

__Note on identifiers:__ The word __fasten__ is being removed from everything the project ships ([EPIC #676](https://github.com/jwilleke/yourphr/issues/676)); the Go module path that made renaming "pure churn" went with the Go stack, and `relay/` now has a module path of its own. Three occurrences stay on purpose and should not be re-litigated:

- the __GPL attribution__ to Fasten OnPrem in `README.md` — a licence obligation
- __`platform_type = 'fasten'`__, a value stored in Go databases the migration reads; `src/migrate/` must keep naming it to read people's data correctly
- upstream identifiers still inside the __Angular frontend__ (`FastenApiService`, `FastenDisplayModel`), which are the remaining bulk and are [#676](https://github.com/jwilleke/yourphr/issues/676)'s next lever

Everything else — the session cookie, paths, filenames, templates — is fair game.

__No runtime dependency on Fasten-operated services. This is a rule, not a preference.__ Nothing YourPHR ships may call a host Fasten runs. The identifier note above is about NAMES; this is about where a patient's browser and this server send requests, which is a different and more serious thing. A self-hosted personal health record whose provider-connection path traverses a third party's infrastructure is not self-hosted in the sense the mission claims, and it is not something the patient is told about on the screen where they connect.

It is also incoherent with the reason this project exists: the paragraph above says YourPHR went standalone BECAUSE upstream's Lighthouse relay moved into the commercial Fasten Connect product. Continuing to call that relay is depending on the thing we forked away from, and it is a liveness risk in every self-hosted instance — if Fasten retires or gates the endpoint, that path breaks everywhere at once, and no operator can fix it without a rebuild.

The last such call, the Angular app's Lighthouse connect gateway, was removed by [#700](https://github.com/jwilleke/yourphr/issues/700). Ours replaced it: `CatalogManager`, `SmartSourceClientProvider` and `relay/`.

When touching provider connection, source authorisation, or the catalog: route through OUR catalog and OUR relay. If a change would add or preserve a call to a Fasten-operated host, stop and raise it rather than carrying it forward because it was already there.

| | |
|---|---|
| Live SMART sync | Generic SMART client + store-and-poll relay + provider catalog — map: [`docs/architecture/SMART-flow-map.md`](./docs/architecture/SMART-flow-map.md) |
| Import without SMART | Manual FHIR R4 JSON + C-CDA/XML (converter sidecar) |
| Deploy | Release-gated images on `vX.Y.Z` only — [`docs/deployment/deployment-contract.md`](docs/deployment/deployment-contract.md) |

### NEVER commit personal health data or unencrypted secrets

This is a __Personal Health Record__ application. Patient data (PHI) and secrets must never enter git history — a leak here is irreversible and a privacy breach. Treat this as a hard rule that overrides convenience.

__Never commit:__

- __The runtime database.__ SQLite files contain all imported PHR. `docker-compose` writes the DB to `./db/`, and the dev config may put `fasten.db` elsewhere. All of `*.db`, `*.db-shm`, `*.db-wal`, `*.sqlite*`, and `/db/` are gitignored — keep it that way.
- __Real FHIR bundles.__ Only ever commit *synthetic* fixtures (Synthea-generated) under `frontend/src/lib/fixtures/` and the harnesses' own `scripts/` fixtures. Never add a real patient export. Drop ad-hoc real bundles in a gitignored dir (`/sample-data/`, `/phi/`, `/patient-data/`).
- __Secrets / keys.__ No real `jwt.issuer.key`, encryption keys, OAuth client secrets, access/refresh tokens, `.env`, `*.pem` / `*.key` / `*.p12` / `*.pfx`. Real config goes in `.env` (gitignored) or environment variables — never in a committed file. The `.env.*.example` templates are committed: placeholders only.
- __Certs.__ `certs/` is gitignored (the app generates its own CA at runtime).

For local development, `cp .env.dev.example .env`; the layering is under __Configuration__ below.

__Before any commit or push:__ run `git status` / `git diff --staged` and confirm no DB, `.env`, key, or real-patient file is staged. Never use `git add -A` / `git add .` blindly — add specific files. If something sensitive was already committed, treat it as compromised: rotate the secret and scrub history (`git filter-repo` / BFG), don't just delete it in a new commit.

### Commands

`Makefile` targets wrap the common ones; the TypeScript suites are npm scripts and are run directly.

```bash
make test              # server (vitest) + frontend (Angular)
make test-frontend     # cd frontend && npx ng test --watch=false  (ChromeHeadless)
make test-e2e          # builds the Angular app, boots the server over it, drives a browser
make serve-server      # npx tsx src/main.ts        (reads <YOURPHR_FAST_STORAGE>/.env, then ./.env)
make serve-frontend    # cd frontend && ng serve --hmr --live-reload -c dev  (proxies to the server)
make migrate           # import a Go v2 instance:  make migrate ARGS="--go … --data …"
make test-relay        # the one Go thing left
make serve-storybook   # component dev/test in isolation
```

__The server's own suites are npm scripts__, and CI runs them one job per script — see `.github/workflows/server-ci.yaml` for the authoritative list.

```bash
npm test               # vitest: unit tests, src/**/__tests__/**
npm run <harness>      # integration harnesses in scripts/: app, auth, config, records, sync,
                       # migrate:tool, process, ssrf, backup, worker, web, demo-reset, …
npm run typecheck      # tsconfig.json  — spans src, scripts, e2e
npm run build          # tsconfig.build.json — src only, tests excluded. NOT the same check.
npm run check:boundary # nothing outside src/http reaches the network
npm run check:store    # no database handle escapes a provider
```

__`typecheck` and `build` read different configs and disagree__ — that difference has turned a green laptop into a red CI run. Before pushing, run the whole `server-ci` list, not a subset.

Run a single test:

```bash
npx vitest run src/app/providers/__tests__/record-text.test.ts
cd frontend && ng test --include='**/badge.component.spec.ts'
```

### Server architecture (`src/`)

Built on the ngdpbase model ([#608](https://github.com/jwilleke/yourphr/issues/608)) — read [`architecture-principles-typescript.md`](https://github.com/jwilleke/ngdpbase/blob/master/docs/planning/architecture-principles-typescript.md) (in ngdpbase) before changing any of it.

- __Entry point__: `src/main.ts` — a subcommand layer ([#654](https://github.com/jwilleke/yourphr/issues/654)) over `src/cli/`: `start` (the default), `migrate`, `reset-password`, `compact` and `reindex` (both with the server stopped), `version`, `help`. An unknown command exits non-zero and never starts a server.
- __Composition root__: `src/app.ts` — `openStores()` and `assembleApp()` build the engine, its managers in dependency order, and the providers configuration selects.
- __Web layer__: `src/server.ts` — routes, the session cookie, the access-log hook, and the demo read-only guard.
- __The manager rule__: a resource has exactly one door. Managers live in `src/framework/` (`ConfigurationManager`) and `src/framework/managers/` (users, sessions, agent tokens, policy, audit, backups, background jobs, jobs, settings, database, email, notifications, filter), and in `src/app/managers/` (records, sources, catalog, glossary, lookups, demo). Providers behind them are chosen by configuration and are the only code that touches a store. `npm run check:store` fails CI if that is breached.
- __Request context__: `src/framework/ApiContext.ts` — who is asking, on every manager call.
- __Records__: `src/app/providers/SqliteRecordsProvider.ts` over `records.db`; the app database is `spike.db` (a name [#676](https://github.com/jwilleke/yourphr/issues/676) still owes you).
- __Migration from Go__: `src/migrate/` — one-way, idempotent, and its exit criterion is a record-for-record verification rather than a successful import.
- __Logging__: `src/log/` — one logger, a ring buffer the Logs page reads, and secret redaction driven by `yourphr.config.secret-keys` ([#638](https://github.com/jwilleke/yourphr/issues/638)).

There is __no code generation__. The Go generators (`go generate`, `tygo`) went with the Go stack; `frontend/src/app/models/patient-access-brands/` was tygo output and is now ordinary source.

#### Configuration

Three layers, one vocabulary: environment > `<data>/config/app-custom-config.json` > shipped defaults in `config/app-default-config.json`. `ConfigurationManager` is the only reader. There is no `config.yaml` and no `--config` flag ([#470](https://github.com/jwilleke/yourphr/issues/470), [#474](https://github.com/jwilleke/yourphr/issues/474)). Bootstrap and secrets come from `<YOURPHR_FAST_STORAGE>/.env` or the ambient environment; everything else is Admin → Configuration. See [`docs/architecture/configuration-system.md`](./docs/architecture/configuration-system.md).

`yourphr.config.env-keys` names the handful of keys the environment OWNS — read-only on the settings screen whether or not the variable is set. Every other key still honours its `YOURPHR_*` variable when one is present; declaring a key in that list does not add the variable, it removes the screen.

#### SMART on FHIR

The SMART client is a provider behind `SourcesManager`, selected by `yourphr.sources.client.provider` with an inert `null` alternative. The OAuth relay (`relay/`, deployed as `ghcr.io/jwilleke/yourphr-relay`) is store-and-poll for the auth code — the server does the token exchange and the relay never sees tokens.

__Live relay-based sync is not a v3 capability yet__, and the stack says so rather than pretending: `GET /api/secure/source/relay-config` reports that none is configured. The gap to a proven production provider is [#408](https://github.com/jwilleke/yourphr/issues/408). Manual FHIR bundle upload is the zero-setup import path ([#736](https://github.com/jwilleke/yourphr/issues/736) restored it after v3.4.0); C-CDA adds one step, running the converter service and setting its address ([#735](https://github.com/jwilleke/yourphr/issues/735), [`docs/import/c-cda.md`](docs/import/c-cda.md)).

### Frontend architecture (`frontend/src/app/`)

Standard Angular 22 module layout:

- `services/` — `fasten-api.service.ts` is the main backend API client; `auth.service.ts` + `auth-interceptor.service.ts` handle JWT; `event-bus.service.ts` for SSE/streaming.
- `pages/`, `components/`, `widgets/` — UI; `models/` — typed view models.
- Backend `/api/secure/events/stream` is a Server-Sent Events endpoint (used for sync/job progress).
- __Long operations are set-and-walk-away — a rule__ (Jim, 2026-10-13, [#905](https://github.com/jwilleke/yourphr/issues/905)). Nothing a patient or admin starts may keep them waiting: removing a source or its data, sync, import, export, backup, restore, reindex. The request starts a background job (ngdpbase's BackgroundJobManager) and returns at once; progress and the outcome arrive as a notification. The server stays responsive throughout. No synchronous work that can block `/healthz` (the k8s liveness probe kills the pod after ~90 s, rolling the work back).
- __Admin-only UI lives under `/admin` — a rule__ (Jim, 2026-10-13, [#904](https://github.com/jwilleke/yourphr/issues/904)). No admin control, listing or tool renders on a patient page or in the top navigation. Outside `/admin` an admin sees at most the doorway (the account menu's "Admin Dashboard" link and "Administrator" label) or a one-line pointer into `/admin`. A new admin page gets an `/admin/...` route and a card on the admin dashboard.

__Yarn Classic is on its way out — do not extend it ([#699](https://github.com/jwilleke/yourphr/issues/699)).__ `frontend/` is the only part of this repository not on npm, and nobody here chose that: the lockfile arrived with the Angular app from fasten-onprem in 2022 (`fa09bfaf`), and `packageManager: yarn@1.22.22` was pinned later only to stop Node/Yarn version drift during the Angular 14→20 upgrade (`2fbd59bb`, closing [#13](https://github.com/jwilleke/yourphr/issues/13)) — freezing the status quo, not endorsing it. `1.22.22` is the FINAL Yarn Classic release; the line is finished and takes no fixes.

Four defects it has already cost us:

- __`yarn audit` exits a severity BITMASK__ (1 info, 2 low, 4 moderate, 8 high, 16 critical), not pass/fail, and `--level` does not filter — it still reports and still counts. That is the whole reason for the 37-line audit-gate workaround in `development.yaml`.
- __`yarn upgrade <pkg>` silently does nothing for a transitive dependency__ and prints `success`. It only re-resolves DIRECT dependencies. Do not read its success as "already fixed" — [#590](https://github.com/jwilleke/yourphr/issues/590) was nearly closed on that misreading.
- __It rewrites the lockfile behind you__: yarn 1.22.22 turns `elliptic "git+https://…git"` back into `"https://…"`, undoing what Dependabot writes. Expect that hunk on unrelated installs and do not commit it.
- __Its lax peer resolution hides real defects.__ `@angular/common` and `@angular/forms`, both declared `^20.3.29`, once resolved to DIFFERENT patches — yarn installs that happily, npm refuses it. Yarn will hide the next one the same way.

Plus the cost of two package managers: `npm audit` reads only the root lockfile, never the frontend's, which is exactly how [#530](https://github.com/jwilleke/yourphr/issues/530) hid a vulnerable `elliptic` in the shipped bundle for months.

So: do not add yarn scripts, yarn-only syntax, or new `resolutions` entries. `resolutions` is a Yarn field npm ignores entirely — a naive `npm install` silently drops every pin there, most of which are security pins from [#416](https://github.com/jwilleke/yourphr/issues/416). Anything new that needs pinning should be written so it survives the move (npm `overrides`). Yarn Berry is not the destination either; the goal is ONE package manager for the repository, and that is npm.

### Deployment

- __Project site:__ `https://yourphr.org` — the public landing/docs site, served by __GitHub Pages__ from this repo's `gh-pages` branch (CNAME=yourphr.org). It is *not* the app.
- __Running instance:__ the app is deployed (internal/LAN, behind Authentik forward-auth) at __`yourphr.nerdsbythehour.com`__.
- __Delivery is RELEASE-GATED (GitOps via Flux).__ [`.github/workflows/release-image.yaml`](.github/workflows/release-image.yaml) builds + pushes __`ghcr.io/jwilleke/yourphr`__ (tags `:X.Y.Z`, `:X.Y`, `:latest`) __only on a `vX.Y.Z` release tag__, or when the GitHub Release is published — a second trigger added because a tag push once produced no run at all ([#658](https://github.com/jwilleke/yourphr/issues/658)). Pushes to `main` are CI-tested but build NO image and do NOT deploy. __Use this filename when checking that a release built__ (`gh run list --workflow=release-image.yaml`): the old name `docker-jwilleke.yaml` no longer exists, and asking for it returns an empty list that is indistinguishable from the [#658](https://github.com/jwilleke/yourphr/issues/658) symptom. Flux (repo `jwilleke/mj-infra-flux`, `apps/production/image-automation/yourphr-policy.yaml`) has a __semver `ImagePolicy`__ that deploys the highest released `:X.Y.Z`. So __to ship anything to the live instance you must cut a release__ (a `patch` release for hotfixes). The k8s app dir is `apps/production/yourphr` and the __namespace is `yourphr`__. The serving Deployment is `yourphr-ts`, whose database is on the `local-path` PVC `yourphr-ts-data` mounted at `/opt/yourphr/data`; the frozen Go Deployment beside it still holds `yourphr-data` at `/opt/fasten/db` as the rollback, which is why both PVCs exist.
- The full contract is in [`docs/deployment/deployment-contract.md`](docs/deployment/deployment-contract.md); cutting a release is in [`docs/development/releasing.md`](./docs/development/releasing.md).
- The image name follows `${{ github.repository }}`, so it tracks the repo name automatically.
