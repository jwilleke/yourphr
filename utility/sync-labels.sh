#!/usr/bin/env bash
# sync-labels.sh — apply the standard label set to a repo.
#
# Idempotent: ADDS or UPDATES the standard labels (name, color, description).
# NEVER deletes labels — your repo-specific labels are left untouched.
# RENAMES a retired label to its replacement first (see RENAMES), so issues keep it: a rename
# carries the label on every issue, where creating the new name beside the old would split them.
#
# Usage:
#   utility/sync-labels.sh                 # current repo (gh infers from cwd)
#   utility/sync-labels.sh owner/repo      # a specific repo
#   utility/sync-labels.sh --all owner     # every active (non-archived, source) repo for owner
#
# Requires: gh (authenticated).
#
# Note: macOS ships bash 3.2, where `set -u` treats "${arr[@]}" on an EMPTY array as an
# unbound variable (fixed in bash 4.4). Expand possibly-empty arrays as
# ${arr[@]+"${arr[@]}"} — outer unquoted, inner quoted — or the no-arg path aborts.

set -euo pipefail

# name|hexcolor|description
LABELS=(
  # --- Priority (mutually exclusive) ---
  "P0|b60205|Broken — stop all work and fix it"
  "P1|d93f0b|Delivers value to the mission"
  "P2|fbca04|Nice to have"
  # --- State: why an issue is not being worked right now (at most one; none = ready) ---
  "in-progress|1d76db|An agent is working on it"
  "needs-verify|0075ca|Done; needs a check a PR review cannot cover, such as a live run"
  "blocked|000000|Blocked on an external dependency or decision"
  "deferred|cccccc|Consciously postponed"
  "need-manager|d876e3|Only the operator (Jim) can do the next step, including answering a question"
  # --- Type (additive) ---
  "security|DC2626|Security: vulnerability alert or security feature work"
  "epic|3e4b9e|Container for work tracked in its own issues"
  "dependencies|0366d6|Dependency updates (Dependabot)"
)

# old|new — a retired label and the label that replaces it.
RENAMES=(
  "in-review|needs-verify"
  "question|need-manager"
  "needs-answer|need-manager"
)

apply_to() {
  local repo_args=()
  [ -n "${1:-}" ] && repo_args=(-R "$1")
  echo "→ labels: ${1:-current repo}"
  local existing spec old new
  existing=$(gh label list --limit 500 --json name --jq '.[].name' ${repo_args[@]+"${repo_args[@]}"})
  for spec in "${RENAMES[@]}"; do
    IFS='|' read -r old new <<<"$spec"
    if printf '%s\n' "$existing" | grep -qxF "$old"; then
      if printf '%s\n' "$existing" | grep -qxF "$new"; then
        echo "   ! both '$old' and '$new' exist — move issues from '$old' to '$new' by hand, then delete '$old'"
      else
        gh label edit "$old" --name "$new" ${repo_args[@]+"${repo_args[@]}"} >/dev/null
        echo "   ↻ $old → $new"
        # Keep the in-memory list current, so a later rename sees this one: a repo with both
        # 'question' and 'needs-answer' renames the first to 'need-manager', and the second must
        # then find 'need-manager' and warn instead of failing on a name that now exists.
        existing=$(printf '%s\n' "$existing" | grep -vxF "$old" || true)
        existing="$(printf '%s\n%s' "$existing" "$new")"
      fi
    fi
  done
  local name color desc
  for spec in "${LABELS[@]}"; do
    IFS='|' read -r name color desc <<<"$spec"
    # ${repo_args[@]+...} — empty-safe on bash 3.2; a plain "${repo_args[@]}" aborts under set -u
    gh label create "$name" --color "$color" --description "$desc" --force ${repo_args[@]+"${repo_args[@]}"} >/dev/null
    echo "   ✓ $name"
  done
}

if [ "${1:-}" = "--all" ]; then
  owner="${2:?usage: sync-labels.sh --all <owner>}"
  gh repo list "$owner" --no-archived --source --limit 200 --json nameWithOwner \
    --jq '.[].nameWithOwner' | while read -r r; do apply_to "$r"; done
else
  apply_to "${1:-}"
fi
