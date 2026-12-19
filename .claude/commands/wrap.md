# /wrap — close the session safely

End-of-session ritual. Run it __last__, before shutting down VS Code. It makes sure every change is
committed, leaves a `▶ Resume here` comment on each issue still in progress, and reports whether it
is safe to close.

## Steps

### Step 1: Survey everything outstanding

Git state:

- `git status -sb` — uncommitted changes, untracked files, branch + ahead/behind
- `git stash list` — forgotten stashes
- `git log --oneline @{u}..HEAD` — unpushed commits

In-flight work that a shutdown would orphan (note status of each, anything of significance):

- __Workflows / background agents__ still running this session (e.g. `/workflows`, background tasks) — capture what each is doing and whether it finished.
- __Running processes__ started this session — dev servers, watchers, background shells, tunnels.
- __CI in progress__ — `gh run list --limit 5` (anything `in_progress`/`queued`).
- __Open PRs awaiting action__ — `gh pr list` (review/merge state).
- __Scheduled tasks / routines__ that will fire (`/schedule` list, cron).

### Step 2: Commit outstanding work

- If the working tree has changes other than intentionally-local files
  (`.claude/settings.local.json`, anything under `private/`), run the `/session-commit` flow to
  commit them (code + a journal entry). Otherwise note "nothing to commit".

### Step 3: Leave the resume pointer on the board

The pointer lives on the issues, not in a file, so the next session finds it on any machine without
a commit. The board's In Progress column is the issues labelled `in-progress`; see
[docs/workflow.md](https://github.com/jwilleke/mjs-project-template/blob/master/docs/workflow.md) for
how labels reach the board.

- List what this session worked on and left unfinished. Each such issue must carry the `in-progress`
  label (`gh issue edit <n> --add-label in-progress`); remove the label from any issue that is no
  longer being worked, setting the state label that now applies instead.
- Check `gh issue list -l in-progress` for issues labelled in progress that nobody is working any
  more, and correct them the same way.
- On each issue left in progress, post one comment starting `▶ Resume here`:

```text
▶ Resume here — yyyy-MM-dd

- Stopped at: one-line summary of where the work stands
- Branch / state: BRANCH, clean | N unpushed | N stashes
- Running / half-done: workflows, background agents, dev servers, in-progress CI, uncommitted or
  partial work — or "none"
- Next step: the next concrete action
- Blockers / notes: or "none"
```

- With no issue in progress, post nothing and say so in the report. Session-wide state that belongs
  to no issue (a stash, a running process) goes in the Step 5 verdict.

The comment reflects only the latest handoff: `/context` and `/work-alone` read the newest
`▶ Resume here` comment on each in-progress issue. The dated session history stays in
`private/project_log.md`.

### Step 4: Push (ask)

- If there are unpushed commits, ask the operator whether to push before shutdown.

### Step 5: Shutdown-readiness verdict

Report one clear verdict:

- ✅ __Safe to close__ — working tree clean (or only intentional local files), commits pushed
  (or explicitly held), nothing running, a resume comment on every in-progress issue (or none in
  progress).
- ⚠️ __Attention__ — list anything a shutdown would interrupt or that would be forgotten:
  still-running workflows / background agents / dev servers, in-progress CI, untracked files
  not committed, stashes, unpushed commits held locally by choice.

## Notes

- `/wrap` is the close bookend to `/context` (open) and complements `/session-commit` (per-chunk).
- `/context` reads the In Progress column and the latest `▶ Resume here` comment on each card to
  restore continuity. No file is committed for the pointer.

## Repo-specific additions

This file is __kit-managed and overwritten wholesale__ on every `install-kit.sh` run — anything
you add here is lost at the next sync, silently until the installer started warning about it.

If this repo needs something extra from `/wrap` — a package manager the kit does not name, a
scanner only this repo has, a path only this repo uses — put it in
`.claude/commands/wrap.local.md`. The kit never writes, reads, or deletes that file.

__Read it, if it exists, and treat its contents as part of this command.__ A rule that is generic
does not belong there: raise it upstream in
[mjs-project-template](https://github.com/jwilleke/mjs-project-template) so every repo gets it.
