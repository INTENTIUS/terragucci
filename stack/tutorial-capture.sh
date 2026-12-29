#!/usr/bin/env bash
#
# Run the tutorial's steps against the example and record what a reader's
# terminal shows.
#
#   stack/tutorial-capture.sh                  every step whose smoke claims pass
#   stack/tutorial-capture.sh <step>...        only these steps
#   stack/tutorial-capture.sh --reuse <step>   one step on the running example, as it stands
#   stack/tutorial-capture.sh --list           every step, what it needs and what it writes
#
# For each step it runs the step's commands and normalizes their output. It
# writes:
#
#   docs-site/src/data/tutorial/<step>.json      commands, output, exit codes
#                                                and the example's hash
#   docs-site/src/data/tutorial/manifest.json    date, commit and versions
#
# A step whose commands, output and example hash are what is committed keeps
# its file; any other difference rewrites it. Only the steps that ran are
# written, so one step's capture never touches another step's file.
#
# The steps run in the order below, and each one starts where the one before it
# left the example. What a step needs (the STEPS table):
#   fresh    it starts from nothing itself (boot)
#   chain    it needs the steps before it: run alone, it boots the example
#            fresh and replays them unrecorded, so pull request and run
#            numbers are those of a full capture
#   booted   it needs the example as committed: run alone, it resets a running
#            example, or boots one
# --reuse skips all of that and runs the step on the example as it stands.
#
# It runs on the capture stack (TG_STACK=capture, stack/instance.sh): its own
# Forgejo, runner and floci, on host ports 100 up, with a stack lock of its
# own, so a capture never makes the smoke claims wait. TG_STACK=shared
# captures on the shared stack instead, holding its lock as before. Output
# naming the capture stack's host ports is written with the shared stack's
# (localhost:3400 as localhost:3300), the ones the tutorial tells a reader.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A person starts a capture (stack/human-gate.sh); --list reads the steps only.
[ "${1:-}" = --list ] || { . "$HERE/human-gate.sh"; human_gate "the tutorial captures on the capture stack, for half an hour or more" capture; }
export TG_STACK="${TG_STACK:-capture}"
# shellcheck source=instance.sh
. "$HERE/instance.sh"
ROOT="$(cd "$HERE/.." && pwd)"
EXAMPLE="$ROOT/example"
DATA="$ROOT/docs-site/src/data/tutorial"
SMOKE="$ROOT/stack/evidence/smoke.json"

log()  { echo "[capture] $*" >&2; }
fail() { log "FAIL: $*"; exit 1; }

# step|needs|claims|the commands it records
STEPS='boot|fresh|boot/tofu|just example up
first-pr|chain|check/tofu|just example change one-root
check|chain|check/tofu|just example change unformatted and just example logs, with the diff tofu fmt would make
one-note|chain|affected/tofu note/grouped report/highlight|just example change module-bump (the pull request is closed afterwards)
wave-waiting|chain|waves/tofu approval/sealed|just example change destroy and merge destroy, with the approve command of the waiting wave 4
wave-refused|chain|waves/tofu approval/sealed refuse/tofu|just example approve, change module-bump and merge module-bump, with both digests and the roots that moved
approved|chain|approval/sealed comment/apply report/wave|just example approve of the plans wave 4 refused, then /terragucci apply on the merged module bump, which leaves the example where pin starts
pin|chain|modules/publish rollout/tofu|just example change pin (the example is reset afterwards)
drift|booted|drift/tofu|just example change drift (the example is reset afterwards)
see-runs|booted|telemetry/dash-pipeline telemetry/dash-changes telemetry/dash-waves telemetry/dash-drift telemetry/dash-estate telemetry/dash-runs telemetry/dash-slos|just see-runs; three runs of the example sent to the observability profile, which fill the dashboards the page describes
tips|booted|tips/tofu|just example change float (the pull request is closed afterwards)'

field() { # step, field number -> that field of the step's row
  awk -F'|' -v s="$1" -v n="$2" '$1 == s { print $n }' <<<"$STEPS"
}

if [ "${1:-}" = --list ]; then
  while IFS='|' read -r step needs claims what; do
    printf '%s\n  needs     %s\n  claims    %s\n  writes    data/tutorial/%s.json\n  records   %s\n' "$step" "$needs" "$claims" "$step" "$what"
  done <<<"$STEPS"
  exit 0
fi

REUSE=""
SELECTED=()
for a in "$@"; do
  case "$a" in
    --reuse) REUSE=1 ;;
    -*) fail "unknown flag '$a' (--list, --reuse)" ;;
    *) [ -n "$(field "$a" 1)" ] || fail "no step '$a'; 'just capture --list' names them"; SELECTED+=("$a") ;;
  esac
done
[ -z "$REUSE" ] || [ ${#SELECTED[@]} = 1 ] || fail "--reuse takes one step"

command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 \
  || { echo "SKIP: Docker is not available, so nothing can be captured."; exit 0; }
[ -f "$SMOKE" ] || fail "no $SMOKE; run 'just smoke-record' first"

mkdir -p "$DATA"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/terragucci-capture.XXXXXX")"
# shellcheck source=mounted.sh
. "$HERE/mounted.sh"
# The step running now: a capture that stops early says which step stopped it.
STEP=""
# shellcheck source=locks.sh
. "$HERE/locks.sh"
trap 'rc=$?; release_mine; [ "$rc" = 0 ] || [ -z "$STEP" ] || log "FAIL: the $STEP step stopped the capture (exit $rc)"; drop_work "$STAGE"' EXIT
# The capture boots, resets and drives the stack's example, so it holds the
# whole stack alone, as stack/smoke.sh's claims hold their parts: on the
# capture stack that waits only for another capture; on the shared stack it
# waits for the claims running from any worktree, and claims started after it
# wait for it.
log "waiting for the $TG_STACK stack to itself (the stack lock in $SMOKE_LOCKS)"
hold_locks "$$.capture" "stack!"

# The example's pipeline runs terragucci from the published CI image its pins
# name, not from this tree. A pipeline that calls a command the image does
# not have yet (plan-note, before 0.4.4) fails that job on every pull request,
# and the recorded output would show failed runs. So the capture checks the
# image first.
pipeline_commands_known() {
  local wf="$EXAMPLE/.forgejo/workflows/terragucci.yml" image tree have missing="" c
  image="$(grep -oE 'ghcr.io/intentius/terragucci-tofu:[^ "'"'"',]*@sha256:[0-9a-f]+' "$wf" | head -1)"
  [ -n "$image" ] || return 0
  (cd "$ROOT" && node scripts/build-cli.mjs >/dev/null)
  tree="$(node "$ROOT/packages/terragucci/dist/terragucci.mjs" --help 2>&1 | awk '/^  terragucci [a-z]/ { print $2 }' | sort -u)"
  have="$(docker run --rm --entrypoint terragucci "$image" --help 2>&1 | awk '/^  terragucci [a-z]/ { print $2 }' | sort -u)"
  for c in $(grep -oE '(^|[^a-z/-])terragucci [a-z][a-z-]+' "$wf" | awk '{ print $2 }' | sort -u); do
    grep -qx "$c" <<<"$tree" || continue
    grep -qx "$c" <<<"$have" || missing="$missing $c"
  done
  [ -z "$missing" ] || fail "the example's pipeline runs terragucci$missing, which its image $image does not have: publish a release with them, or pin images that have them, before capturing"
  log "the pipeline's image $image has every command the pipeline runs"
}
pipeline_commands_known

# The example's hash: every file under example/, path and content, with the
# pipeline's image references left out (a release moves them, and no capture
# shows them). `just tutorial-check` computes it (`--hash`) and lists a
# capture made from an older example as stale.
SOURCE_HASH="$(cd "$ROOT" && node scripts/tutorial-check.mjs --hash)"

claims_pass() { # claim...
  local c
  for c in "$@"; do
    [ "$(jq -r --arg c "$c" '.claims[] | select(.claim == $c and (.forge // "forgejo") == "forgejo" and (.binary // "tofu") == "tofu") | .verdict' "$SMOKE")" = pass ] || return 1
  done
}

# The capture stack's host ports, written as the shared stack's: a reader's
# stack listens where the tutorial says.
PORT_SED=()
for pair in FORGEJO:3300 FLOCI:4580 GRAFANA:3310 PROMETHEUS:9190 TEMPO:3210 OTLP:4328 FOUNTAIN:4010 REGISTRY:5050; do
  var="TERRAGUCCI_${pair%%:*}_PORT"; want="${pair#*:}"
  [ "${!var:-$want}" = "$want" ] || PORT_SED+=(-e "s/localhost:${!var}([^0-9]|\$)/localhost:$want\1/g")
done

# Output a reader would see, with what changes run to run made stable.
normalize() {
  sed -E ${PORT_SED[@]+"${PORT_SED[@]}"} \
    -e 's/ready in [0-9]+s/ready in 90s/' \
    -e 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z //' \
    -e 's/\x1b\[[0-9;]*m//g' \
    -e '/wiping floci and the example repo/d'
}

# A replayed step runs its commands to put the example where the next step
# expects it, but writes nothing.
REPLAY=""

# step name -> appends one command's record to $STAGE/<step>.cmds, and keeps
# the raw output in $STAGE/last.out for the step to read numbers from.
run_cmd() { # step, shown command, real command...
  local step="$1" shown="$2"; shift 2
  local out rc=0
  out="$("$@" 2>&1 </dev/null)" || rc=$?
  printf '%s\n' "$out" > "$STAGE/last.out"
  jq -n --arg cmd "$shown" --arg out "$(normalize <<<"$out")" --argjson rc "$rc" \
    '{cmd: $cmd, output: $out, exit: $rc}' >> "$STAGE/$step.cmds"
  log "$shown -> exit $rc"
}

# A step's output is not what its page says: the step writes nothing, and the
# capture fails at the end.
REFUSED=""
refuse() { # step, why
  log "FAIL: $1: $2; its output would not show what the page says, so it is not written"
  REFUSED="$REFUSED $1"
}

# The last command printed the line the page is about, or the step is refused.
expect() { # step, line (regex), why
  [ -z "$REPLAY" ] || return 0
  grep -qE "$2" "$STAGE/last.out" || refuse "$1" "$3"
}

# The pull request's plan run the last command printed, as example.sh prints
# it ("run N for <sha> (pull_request): <status> (<url>)"), ended in success.
expect_plan() { # step
  expect "$1" '^\[example\] run [0-9]+ for [0-9a-f]+ \(pull_request\): success ' "the pull request's plan run did not succeed"
}

# Write a step's file when its commands or their output differ from what is
# committed. A refused step writes nothing and is listed at the end.
INCOMPLETE=""
commit_step() { # step
  local step="$1"
  local new="$STAGE/$step.json" old="$DATA/$step.json"
  case " $REFUSED " in *" $step "*) INCOMPLETE="$INCOMPLETE $step"; return ;; esac
  jq -s --arg s "$step" --arg h "$SOURCE_HASH" '{step: $s, source_hash: $h, commands: .}' "$STAGE/$step.cmds" > "$new"
  if [ -f "$old" ] && [ "$(jq -S . "$old")" = "$(jq -S . "$new")" ]; then
    log "$step: unchanged, file kept"
    return
  fi
  cp "$new" "$old"
  CHANGED=1
  log "$step: written"
}

CHANGED=0

# The stack's Forgejo: URL, TOKEN, USER, api and REPO.
forge() {
  # shellcheck disable=SC1091
  . "${TG_STATE:-$HERE/.state}/forgejo.env"
  # shellcheck source=lib.sh
  . "$HERE/lib.sh"
  # lib.sh's api, made to say which step's request failed and its URL.
  eval "lib_api() $(declare -f api | tail -n +2)"
  api() { lib_api "$@" || { local rc=$?; log "${STEP:-capture}: ${*: -1} failed (curl exit $rc)"; return "$rc"; }; }
  REPO="$USER/example"
}

pr_in_output() { grep -o 'pulls/[0-9]*' "$STAGE/last.out" | tail -1 | cut -d/ -f2 || true; }

# A comment on a pull request, as the repo's admin, as a reader writes one.
# Waits for the run it started (the first issue_comment run newer than the
# comment) to finish.
say() { # repo, pull request number, text
  local repo="$1" last run="" deadline
  # Forgejo's runs API filters by push and pull_request events, not by
  # issue_comment, so the comment's runs are picked out here.
  last="$(api "$URL/api/v1/repos/$repo/actions/runs?limit=50" | jq '[.workflow_runs[]? | select(.event == "issue_comment") | .id] | max // 0')"
  api -o /dev/null -H 'content-type: application/json' -X POST -d "$(jq -cn --arg b "$3" '{body: $b}')" \
    "$URL/api/v1/repos/$repo/issues/$2/comments" || return 0
  deadline=$(( $(date +%s) + ${TERRAGUCCI_VALIDATE_TIMEOUT:-900} ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    run="$(api "$URL/api/v1/repos/$repo/actions/runs?limit=50" \
      | jq -c --argjson l "$last" '[.workflow_runs[]? | select(.event == "issue_comment" and .id > $l)] | min_by(.id) // empty')"
    case "$(jq -r '.status // empty' <<<"${run:-null}")" in
      success|failure|cancelled|skipped) break ;;
    esac
    sleep 3
  done
  log "${STEP:-capture}: '$3' on $repo#$2: its run ended '$(jq -r '.status // "unknown"' <<<"${run:-null}")'"
}

# Close a scenario's pull request on the example and delete its branch, so
# the steps after it start from the example as committed.
close_change() { # pull request number, branch
  [ -z "$1" ] || api -o /dev/null -H 'content-type: application/json' -X PATCH -d '{"state":"closed"}' "$URL/api/v1/repos/$REPO/pulls/$1" || true
  api -o /dev/null -X DELETE "$URL/api/v1/repos/$REPO/branches/${2//\//%2F}" || true
}

# ── the steps ──────────────────────────────────────────────────────────────

step_boot() {
  # A reader's first boot starts from nothing, so the example does too: its
  # repo is made afresh and floci wiped, as the smoke claims' settle does. The
  # stack itself stays up: other worktrees drive the same Forgejo with tokens
  # of their own, so tearing it down (stack/down.sh) would break every one of
  # them after this capture lets go of the stack lock.
  run_cmd boot "just example up" "$HERE/example.sh" up --fresh
  expect boot 'resources are in floci' "the example did not boot"
  forge
}

step_first_pr() {
  run_cmd first-pr "just example change one-root" "$HERE/example.sh" change one-root
  expect_plan first-pr
}

step_check() {
  run_cmd check "just example change unformatted" "$HERE/example.sh" change unformatted
  local pr sha; pr="$(pr_in_output)"
  sha="$(sed -n 's#.*pushed change/unformatted at \([0-9a-f]*\).*#\1#p' "$STAGE/last.out" | head -1)"
  run_cmd check "just example logs" "$HERE/example.sh" logs
  expect check '[.]tf$' "the failed check's log names no file"
  # Wait until the fmt job has pushed its commit to the branch, so the next
  # step starts from the branch as the page leaves it.
  if [ -n "$pr" ] && [ -z "$REPLAY" ]; then
    local deadline=$(( $(date +%s) + ${TERRAGUCCI_VALIDATE_TIMEOUT:-900} ))
    until [ -z "$sha" ] || [ "$(remote_head "$REPO" change/unformatted)" != "$(api "$URL/api/v1/repos/$REPO/git/commits/$sha" | jq -r '.sha // empty')" ] \
      || [ "$(date +%s)" -ge "$deadline" ]; do sleep 3; done
  fi
}

# The module bump on the example as booted: one note for twelve roots. The
# pull request is closed afterwards, so the destroy and the refusal below
# start from the example as committed; wave-refused opens the bump again.
step_one_note() {
  run_cmd one-note "just example change module-bump" "$HERE/example.sh" change module-bump
  expect_plan one-note
  close_change "$(pr_in_output)" change/module-bump
}

# The example's gate is on-destructive, so only a change that destroys makes a wave
# wait. Merge the destroy scenario as the reader would, and read what waits.
step_wave_waiting() {
  run_cmd wave-waiting "just example change destroy" "$HERE/example.sh" change destroy
  expect_plan wave-waiting
  run_cmd wave-waiting "just example merge destroy" "$HERE/example.sh" merge destroy
  expect wave-waiting 'terragucci approve wave-' "no wave waited for an approval"
}

# Approve that wave, then merge a change that moves its plans: it refuses.
step_wave_refused() {
  run_cmd wave-refused "just example approve" "$HERE/example.sh" approve
  run_cmd wave-refused "just example change module-bump" "$HERE/example.sh" change module-bump
  run_cmd wave-refused "just example merge module-bump" "$HERE/example.sh" merge module-bump
  expect wave-refused 'changed after it was approved' "no wave was refused"
  expect wave-refused 'planned differently since' "the output names no root that moved"
}

# A reader who read the moved plans approves them, and asks for the apply
# again on the merged pull request. The approval is a commit on
# chant/lifecycle; the comment's apply-comment job resumes at wave 4.
step_approved() {
  run_cmd approved "just example approve" "$HERE/example.sh" approve
  # The comment's apply puts the example where pin starts.
  local pr
  pr="$(api "$URL/api/v1/repos/$REPO/pulls?state=closed&limit=50" | jq -r '[.[] | select(.head.ref == "change/module-bump" and .merged)] | max_by(.number) | .number // empty')"
  [ -n "$pr" ] || { log "approved: no merged module-bump pull request"; return 0; }
  say "$REPO" "$pr" "/terragucci apply"
}

# Publish modules/service and open the first rollout wave. The scenario pins
# the roots first, so it leaves main changed: reset afterwards so the steps
# after this one start from the example as committed.
step_pin() {
  "$HERE/example.sh" reset >/dev/null 2>&1 || log "pin: reset failed"
  run_cmd pin "just example change pin" "$HERE/example.sh" change pin
  expect pin 'Pull request +http' "the rollout opened no pull request"
  "$HERE/example.sh" reset >/dev/null 2>&1 || log "pin: reset failed"
}

# Drift: delete a queue outside Terraform. Reset afterwards, so the queue
# comes back.
step_drift() {
  run_cmd drift "just example change drift" "$HERE/example.sh" change drift
  expect drift '^deleted ' "no queue was deleted"
  "$HERE/example.sh" reset >/dev/null 2>&1 || log "drift: reset failed"
}

# The dashboards (the see-your-runs page): three runs of the example sent to
# the observability profile, which fill the dashboards the page describes.
step_see_runs() {
  run_cmd see-runs "just see-runs" "$HERE/see-runs.sh"
  [ "$(jq -s '.[-1].exit' "$STAGE/see-runs.cmds")" = 0 ] || fail "see-runs: just see-runs failed, so the dashboards would be empty: $(tail -3 "$STAGE/last.out")"
}

# Tips: the float scenario lets dev search's provider float.
step_tips() {
  forge
  run_cmd tips "just example change float" "$HERE/example.sh" change float
  expect_plan tips
  close_change "$(pr_in_output)" change/float
}

# ── which steps run ────────────────────────────────────────────────────────

ALL=""; [ ${#SELECTED[@]} = 0 ] && ALL=1
selected() { [ -n "$ALL" ] && return 0; local s; for s in "${SELECTED[@]}"; do [ "$s" = "$1" ] && return 0; done; return 1; }

# The last selected step that needs the steps before it: everything of the
# fresh/chain kind up to it is replayed when it is not itself selected.
LAST_CHAIN=-1
i=0
while IFS='|' read -r step needs _; do
  if [ -z "$REUSE" ] && selected "$step" && [ "$needs" = chain ]; then LAST_CHAIN=$i; fi
  i=$((i + 1))
done <<<"$STEPS"

READY=""      # the example is up, at the state this step expects
SKIPPED=""
i=0
while IFS='|' read -r -u 3 step needs claims _; do
  fn="step_${step//-/_}"
  if selected "$step" && [ -z "$REUSE" ]; then
    :
  elif selected "$step"; then
    # --reuse: the example as it stands.
    [ "$needs" = fresh ] || forge
    READY=1
  elif [ $i -lt $LAST_CHAIN ] && { [ "$needs" = fresh ] || [ "$needs" = chain ]; }; then
    log "$step: replayed, unrecorded"
    rm -f "$STAGE/$step.cmds"
    STEP="$step"; REPLAY=1; "$fn"; REPLAY=""; READY=1
    i=$((i + 1)); continue
  else
    i=$((i + 1)); continue
  fi
  # shellcheck disable=SC2086
  if ! claims_pass $claims; then
    log "$step: skipped, its claims ($claims) do not all pass"
    SKIPPED="$SKIPPED $step"
    i=$((i + 1)); continue
  fi
  STEP="$step"
  # A full capture reaches a booted step with the example as committed (pin
  # and drift reset after themselves). Steps named alone reset it first.
  if [ "$needs" = booted ] && [ -z "$REUSE" ] && { [ -z "$READY" ] || [ -z "$ALL" ]; }; then
    if "$HERE/example.sh" verify >/dev/null 2>&1; then
      log "$step: resetting the running example"
      forge; "$HERE/example.sh" reset >/dev/null 2>&1 || fail "$step: 'just example reset' failed"
    else
      log "$step: booting the example"
      REPLAY=1; step_boot; REPLAY=""
    fi
  elif [ -z "$READY" ] && [ "$needs" = chain ]; then
    REPLAY=1; step_boot; REPLAY=""
  fi
  "$fn"
  READY=1
  commit_step "$step"
  i=$((i + 1))
done 3<<<"$STEPS"
STEP=""

if [ "$CHANGED" = 1 ] || [ ! -f "$DATA/manifest.json" ]; then
  # shellcheck disable=SC1091
  . "${TG_STATE:-$HERE/.state}/forgejo.env"
  jq -n \
    --arg at "$(date -u +%Y-%m-%d)" \
    --arg commit "$(git -C "$ROOT" rev-parse --short HEAD)" \
    --arg tofu "$(sed -n 's/^  TOFU_VERSION: "\(.*\)"/\1/p' "$ROOT/example/.forgejo/workflows/terragucci.yml")" \
    --arg provider "$(sed -n 's/^ *version = "\([0-9.]*\)"/\1/p' "$ROOT/example/envs/dev/orders/main.tf" | head -1)" \
    --arg forgejo "$(curl -fsS "$TERRAGUCCI_FORGEJO_URL/api/v1/version" | jq -r .version | cut -d+ -f1)" \
    --arg floci "$(tg_forge_image floci | sed -n 's#.*@sha256:\(.\{12\}\).*#\1#p')" \
    '{captured: $at, commit: $commit, tofu: $tofu, aws_provider: $provider, forgejo: $forgejo, floci: $floci}' \
    > "$DATA/manifest.json"
  log "wrote manifest.json"
fi
if [ -n "$INCOMPLETE" ]; then fail "not written, the output was not what the page says:$INCOMPLETE"; fi
if [ -z "$ALL" ] && [ -n "$SKIPPED" ]; then fail "not captured, their claims do not pass:$SKIPPED"; fi
log "done"
