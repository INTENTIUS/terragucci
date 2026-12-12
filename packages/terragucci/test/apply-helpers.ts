/** What the applyWave tests share: a work tree with an origin, a fake tofu, the gate ledger's records and an approval. */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { type PendingRecord } from "../src/apply";
import { git, tmp, write } from "./helpers";

// Hours from the start of the run: chant stamps the pending facts it records with the time it runs, so an approval at T(h) is newer than any of them.
export const T0 = Date.now();
export const T = (h: number): string => new Date(T0 + h * 3600_000).toISOString();
export const pending = (gate: string, digest: string, at: number, hours = 48): PendingRecord => ({
  version: 1, kind: "pending", op: "tf-apply", gate, timestamp: T(at), expiresAt: T(at + hours), planDigest: digest,
});
export const resolution = (gate: string, digest: string, at: number) => ({ version: 1 as const, op: "tf-apply", gate, resolvedBy: "alice", timestamp: T(at), planDigest: digest });

/**
 * A fake tofu for chant's terraform-apply step, which runs the binary in the
 * root's directory: plan writes the root into the plan file, show -json
 * prints $PLANS/<root>.json, apply logs the root, and each call goes to
 * $LOG.calls.
 */
export const STEP_FAKE = `#!/usr/bin/env bash
if [[ "$1" == -chdir=* ]]; then dir="\${1#-chdir=}"; shift; else dir="$PWD"; fi
root="$(basename "$dir")"
if [ -n "$LOG" ]; then echo "$root $*" >> "$LOG.calls"; fi
case "$1" in
  plan) for a in "$@"; do case "$a" in -out=*) o="\${a#-out=}"; case "$o" in /*) ;; *) o="$dir/$o" ;; esac; echo "$root" > "$o" ;; esac; done; echo "Plan: 1 to add" ;;
  show) f="\${@: -1}"; case "$f" in /*) ;; *) f="$dir/$f" ;; esac; if [ -f "$f" ]; then cat "$PLANS/$(cat "$f").json"; else echo '{"values":{}}'; fi ;;
  apply) echo "applied $root" >> "$LOG"; echo "Apply complete! Resources: 1 added, 0 changed, 0 destroyed." ;;
  output) echo "{}" ;;
  version) echo '{"terraform_version":"1.8.0"}' ;;
esac
exit 0
`;

/** The fake tofu every wave test runs: waves plan and apply on chant's step (terragucci#1303). */
export const FAKE = STEP_FAKE;

/** Every directory under `dir`, relative, the way a wave names its roots. */
function directories(dir: string, at = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, at))) {
    if (name === ".git" || name === "node_modules") continue;
    const rel = at ? `${at}/${name}` : name;
    if (statSync(join(dir, rel)).isDirectory()) out.push(rel, ...directories(dir, rel));
  }
  return out;
}

/**
 * Give each of `roots` an accepted plan on origin's chant/lifecycle, as the
 * waves' first-plan hold reads it (../src/first-plan.ts), so a wave that only
 * creates applies as it did before the hold. The branch holds that one file.
 */
export function acceptRoots(origin: string, roots: string[]): void {
  const clone = join(tmp("tg-accept-"), "l");
  execFileSync("git", ["clone", "-q", origin, clone]);
  git(clone, "checkout", "-q", "--orphan", "chant/lifecycle");
  git(clone, "rm", "-rfq", "--ignore-unmatch", ".");
  mkdirSync(join(clone, "_gates/tf-apply"), { recursive: true });
  writeFileSync(join(clone, "_gates/tf-apply/accepted.jsonl"), roots.map((root) => JSON.stringify({ version: 1, kind: "accepted-plan", op: "tf-apply", root, via: "no-change-after-adoption", migration: "seed", timestamp: T(-1) })).join("\n") + "\n");
  git(clone, "add", "_gates/tf-apply/accepted.jsonl");
  git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "accepted plans");
  git(clone, "push", "-q", "origin", "chant/lifecycle");
}

/**
 * `files` are committed on main, the base the seal rule reads. Every directory
 * in the work tree has an accepted plan, unless `fresh`: a root that was
 * never applied, which the first-plan hold stops at its first create.
 */
export function setup(files: Record<string, string> = {}, o: { fresh?: boolean } = {}): { work: string; origin: string; bin: string; log: string } {
  const dir = tmp("tg-wave-");
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", origin);
  const work = join(dir, "work");
  mkdirSync(join(work, "a"), { recursive: true });
  git(work, "init", "-q", "-b", "main");
  write(work, files);
  git(work, "add", "-A");
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  const plans = join(dir, "plans");
  mkdirSync(plans);
  writeFileSync(join(plans, "a.json"), JSON.stringify({ resource_changes: [{ address: "terraform_data.x", mode: "managed", type: "terraform_data", name: "x", change: { actions: ["create"], before: null, after: { input: "1" }, after_unknown: {} } }] }));
  const bin = join(dir, "tofu");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  vi.stubEnv("PLANS", plans);
  vi.stubEnv("LOG", join(dir, "apply.log"));
  if (!o.fresh) acceptRoots(origin, directories(work));
  return { work, origin, bin, log: join(dir, "apply.log") };
}

/** Append one resolution line to origin's ledger, as `chant approve` would from a person's machine. */
export function approve(origin: string, line: Record<string, unknown>): void {
  const clone = join(tmp("tg-approve-"), "l");
  execFileSync("git", ["clone", "-q", "-b", "chant/lifecycle", origin, clone]);
  const file = join(clone, "_gates/tf-apply.jsonl");
  writeFileSync(file, `${readFileSync(file, "utf-8").replace(/\n$/, "")}\n${JSON.stringify(line)}`);
  git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "approve");
  git(clone, "push", "-q", "origin", "chant/lifecycle");
}
