#!/usr/bin/env bash
#
# The account tg-cold-start (terragucci#1560) starts from: every bucket its
# roots declare, live in floci, untagged, and no state anywhere. seed.sh runs
# it as one of the scenario's needs, before the base is pushed.
#
#   bash stack/harness/scenarios/tg-cold-start/stock.sh
#
# 1. It backs out what an earlier run of the scenario wrote, as the tutorial's
#    "Backing out" section does by hand: every tofu-* tag on the buckets goes
#    (S3 keeps a bucket's tags as one set, so the set is deleted), and the
#    estates' records and outputs (tofu-records/<estate>/, tofu-outputs/<estate>/)
#    in demo-live-records are deleted.
# 2. A root none of whose buckets is in floci is applied by stock OpenTofu in
#    the tofu CI image on the stack's network: base/app, base/data and the
#    BREAK arm's overlays/break/late, each with its cloud block overridden by
#    a local backend whose state is written inside the container and goes
#    with it. A root with some of its buckets and not others is refused:
#    stock OpenTofu with no state would create the ones that are there again.
#
# It ends with every bucket there and carrying no tofu-estate tag, or exits 1.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
log() { echo "[stock tg-cold-start] $*" >&2; }
fail() { log "FAIL: $*"; return 1; }
# shellcheck source=../../../lib.sh
. "$ROOT/stack/lib.sh"
# shellcheck source=../../../mounted.sh
. "$ROOT/stack/mounted.sh"

RECORDS=demo-live-records
ESTATES=(hs-tg-cold-start-app hs-tg-cold-start-data hs-tg-cold-start-late)
# root directory (under this scenario) -> its buckets
ROOTS=(base/app base/data overlays/break/late)
buckets_of() {
  case "$1" in
    base/app) echo hs-tg-cold-start-web hs-tg-cold-start-logs-0 hs-tg-cold-start-logs-1 ;;
    base/data) echo hs-tg-cold-start-raw hs-tg-cold-start-curated hs-tg-cold-start-archive ;;
    overlays/break/late) echo hs-tg-cold-start-late ;;
  esac
}
has_bucket() { curl -fsS -o /dev/null -I "$FLOCI/$1" 2>/dev/null; }
estate_tag() { curl -fsS "$FLOCI/$1?tagging" 2>/dev/null | tr -d '\n' | sed -n 's#.*<Key>tofu-estate</Key><Value>\([^<]*\)</Value>.*#\1#p'; }

# 1. Back out.
for r in "${ROOTS[@]}"; do
  for b in $(buckets_of "$r"); do
    has_bucket "$b" || continue
    if [ -n "$(estate_tag "$b")" ]; then
      curl -fsS -o /dev/null -X DELETE "$FLOCI/$b?tagging" || fail "the tags of $b could not be deleted" || exit 1
      log "$b: its tags deleted"
    fi
  done
done
for e in "${ESTATES[@]}"; do
  for prefix in "tofu-records/$e/" "tofu-outputs/$e/"; do
    keys="$(curl -fsS "$FLOCI/$RECORDS?list-type=2&prefix=$prefix" 2>/dev/null | grep -o '<Key>[^<]*</Key>' | sed -E 's#</?Key>##g' || true)"
    for k in $keys; do curl -fsS -o /dev/null -X DELETE "$FLOCI/$RECORDS/$k" || fail "s3://$RECORDS/$k could not be deleted" || exit 1; done
    [ -z "$keys" ] || log "s3://$RECORDS/$prefix: $(echo "$keys" | wc -l | tr -d ' ') object(s) deleted"
  done
done

# 2. Apply each root none of whose buckets is there.
todo=()
for r in "${ROOTS[@]}"; do
  there=0; all=0
  for b in $(buckets_of "$r"); do all=$((all + 1)); ! has_bucket "$b" || there=$((there + 1)); done
  if [ "$there" = "$all" ]; then log "$r: every bucket is in floci already"; continue; fi
  [ "$there" = 0 ] || { fail "$r: $there of its $all buckets are in floci; delete them, or start floci afresh, and run this again"; exit 1; }
  todo+=("$r")
done
if [ ${#todo[@]} -gt 0 ]; then
  image="$(cd "$ROOT" && npx tsx scripts/images.ts tags | awk '$1 == "tofu" { print $2 }')"
  docker image inspect "$image" >/dev/null 2>&1 || { fail "no CI image $image; run 'just images' first"; exit 1; }
  work="$(mktemp -d "${TMPDIR:-/tmp}/tg-cold-stock.XXXXXX")"
  i=0
  for r in "${todo[@]}"; do
    i=$((i + 1))
    mkdir -p "$work/$i"
    (cd "$HERE/$r" && tar --exclude=estate.chdf.hcl --exclude=.terraform -cf - .) | (cd "$work/$i" && tar -xf -)
    # An override's backend block takes the place of the cloud block; its state stays in the container.
    printf 'terraform {\n  backend "local" {\n    path = "/tmp/stock-%s.tfstate"\n  }\n}\n' "$i" > "$work/$i/stock_override.tf"
    log "$r: applying with stock OpenTofu"
  done
  run_copied --rm --network "$TG_NETWORK" -v "$work:/work" \
    -e AWS_ENDPOINT_URL=http://floci:4566 -e AWS_ACCESS_KEY_ID=test -e AWS_SECRET_ACCESS_KEY=test -e AWS_REGION=us-east-1 \
    --entrypoint sh "$image" -c 'for d in /work/*/; do (cd "$d" && tofu init -input=false -no-color >/dev/null && tofu apply -input=false -auto-approve -no-color) || exit 1; done' >&2 \
    || { fail "the stock apply failed"; exit 1; }
fi

# Every bucket there, none carrying an estate.
for r in "${ROOTS[@]}"; do
  for b in $(buckets_of "$r"); do
    has_bucket "$b" || { fail "$b is not in floci after the stock apply"; exit 1; }
    [ -z "$(estate_tag "$b")" ] || { fail "$b still carries tofu-estate $(estate_tag "$b")"; exit 1; }
  done
done
log "every bucket of app, data and late is in floci with no tofu-estate tag, and no state of them is kept"
