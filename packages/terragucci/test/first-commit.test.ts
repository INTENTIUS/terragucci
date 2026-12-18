// A repository's first commit, end to end (terragucci#1579): its base is the
// empty tree, which holds no config, hooks or rules. tf-plan plans and checks
// the policy, and tf-apply gates the wave, waits for an approval, and applies
// it once approved. The other wave tests commit their files, then a second
// commit, so none of them starts from a single commit.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyWave, parseLedger } from "../src/apply";
import { runStage } from "../src/report/stage";
import type { PolicyExec } from "../src/report/policy";
import { git, tmp, write } from "./helpers";
import { FAKE, T, approve } from "./apply-helpers";

/** A work tree whose one commit holds `files`, pushed to a bare origin, with the fake tofu the wave tests run. */
function firstCommit(files: Record<string, string>): { work: string; origin: string; bin: string; log: string } {
  const dir = tmp("tg-first-");
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", origin);
  const work = join(dir, "work");
  mkdirSync(join(work, "a"), { recursive: true });
  git(work, "init", "-q", "-b", "main");
  write(work, files);
  git(work, "add", "-A");
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  const plans = join(dir, "plans");
  mkdirSync(plans);
  writeFileSync(join(plans, "a.json"), JSON.stringify({ format_version: "1.2", resource_changes: [{ address: "terraform_data.x", mode: "managed", type: "terraform_data", name: "x", change: { actions: ["create"], before: null, after: { input: "1" }, after_unknown: {} } }] }));
  const bin = join(dir, "tofu");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  vi.stubEnv("PLANS", plans);
  vi.stubEnv("LOG", join(dir, "apply.log"));
  return { work, origin, bin, log: join(dir, "apply.log") };
}

/** conftest on the path, passing every plan. */
const passing: PolicyExec = async (_f, args) => (args[0] === "--version" ? { status: 0, stdout: "", stderr: "" } : { status: 0, stdout: JSON.stringify([{ filename: "plan.json", namespace: "main", successes: 1 }]), stderr: "" });

describe("a repository's first commit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("plans with the policy on, then gates its wave, waits for an approval and applies once approved", { timeout: 120_000 }, async () => {
    const { work, origin, bin, log } = firstCommit({
      "terragucci.yml": 'roots: ["a"]\npolicy:\n  path: policy\n',
      "policy/p.rego": 'package main\n\ndeny contains "never" if { input.never }\n',
      "a/main.tf": 'resource "terraform_data" "x" {\n  input = 1\n}\n',
    });
    expect(git(work, "rev-list", "--count", "HEAD").trim()).toBe("1");
    const planned: string[] = [];
    const plan = await runStage("tf-plan", work, { binary: bin, layers: [["a"]], out: join(tmp(), "report"), env: { ...process.env }, policy: { exec: passing } }, (l) => planned.push(l));
    expect(planned.join("\n")).toContain("a: policy passed");
    expect(plan.report.roots.map((r) => [r.path, r.status, r.policy?.result])).toEqual([["a", "planned", "passed"]]);

    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const opts = { wave: 1, layers: [["a"]], binary: bin, gate: "always" as const, env: {}, policy: { exec: passing } };
    expect(await applyWave(work, { ...opts, now: T(1) }), lines.join("\n")).toBe(3);
    expect(lines.join("\n")).toContain("a: policy passed");
    expect(existsSync(log)).toBe(false);
    const pending = parseLedger(git(origin, "show", "chant/lifecycle:_gates/tf-apply.jsonl")).pending;
    expect(pending).toHaveLength(1);
    approve(origin, { version: 1, kind: "resolution", op: "tf-apply", gate: pending[0]!.gate, resolvedBy: "alice", timestamp: T(2), planDigest: pending[0]!.planDigest! });
    expect(await applyWave(work, { ...opts, now: T(3) }), lines.join("\n")).toBe(0);
    expect(readFileSync(log, "utf-8")).toContain("applied a");
  });
});
