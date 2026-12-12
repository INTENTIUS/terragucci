import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APPLIED_PATH, applyWave, decidedPath, parseApplied as readApplied, parseLedger } from "../src/apply";
import { acceptAll, git, tmp } from "./helpers";
import { T, FAKE } from "./apply-helpers";

describe("planning a wave's roots", () => {
  afterEach(() => vi.restoreAllMocks());

  /**
   * A fake tofu, run in the root's directory as chant's step runs it, whose plan counts the plans running together in $RUN and
   * appends each count to $RUN/counts, and whose init and apply do the same in $RUN/inits and $RUN/applies.
   */
  const COUNTING = `#!/usr/bin/env bash
root="$(basename "$PWD")"
case "$1" in
  init)
    touch "$RUN/initing.$root"
    ls "$RUN" | grep -c '^initing\\.' >> "$RUN/inits"
    sleep 0.1
    rm -f "$RUN/initing.$root" ;;
  plan)
    for a in "$@"; do case "$a" in -out=*) echo "$root" > "\${a#-out=}" ;; esac; done
    touch "$RUN/running.$root"
    ls "$RUN" | grep -c '^running\\.' >> "$RUN/counts"
    sleep 0.3
    rm -f "$RUN/running.$root"
    echo "Plan: 1 to add" ;;
  show) if [ -f "\${@: -1}" ]; then echo '{"resource_changes":[{"address":"terraform_data.x","mode":"managed","type":"terraform_data","name":"x","change":{"actions":["create"],"before":null,"after":{},"after_unknown":{}}}]}'; else echo '{"values":{}}'; fi ;;
  output) echo "{}" ;;
  version) echo '{"terraform_version":"1.8.0"}' ;;
  apply)
    touch "$RUN/applying.$root"
    ls "$RUN" | grep -c '^applying\\.' >> "$RUN/applies"
    sleep 0.3
    mv "$RUN/applying.$root" "$RUN/applied.$root"
    echo "Apply complete! Resources: 0 added, 0 changed, 0 destroyed." ;;
esac
exit 0
`;

  function wave(roots: string[]): { work: string; bin: string; run: string } {
    const dir = tmp("tg-bound-");
    const work = join(dir, "work");
    for (const r of roots) mkdirSync(join(work, r), { recursive: true });
    // chant reads the wave's rules at a commit, and the gate's ledger on origin.
    const origin = join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", origin);
    git(work, "init", "-q", "-b", "main");
    git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
    git(work, "remote", "add", "origin", origin);
    git(work, "push", "-q", "origin", "main");
    acceptAll(origin, work);
    const run = join(dir, "run");
    mkdirSync(run);
    const bin = join(dir, "tofu");
    writeFileSync(bin, COUNTING);
    chmodSync(bin, 0o755);
    vi.stubEnv("RUN", run);
    vi.spyOn(console, "log").mockImplementation(() => {});
    return { work, bin, run };
  }
  const most = (run: string, file = "counts"): number => Math.max(...readFileSync(join(run, file), "utf-8").split("\n").filter(Boolean).map(Number));
  const roots = ["r1", "r2", "r3", "r4", "r5", "r6"];

  // chant's step plans and applies up to parallelism roots at once, their inits one at a time on the wave's provider cache (chant issue 4864).
  it("plans and applies up to --parallelism roots at once on chant's step, with their inits one at a time, and says so", async () => {
    const { work, bin, run } = wave(roots);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    expect(await applyWave(work, { wave: 1, layers: [roots], binary: bin, gate: "never", env: process.env, parallelism: 2 }), lines.join("\n")).toBe(0);
    expect(most(run)).toBe(2);
    expect(readFileSync(join(run, "applies"), "utf-8").split("\n").filter(Boolean)).toHaveLength(roots.length);
    expect(most(run, "applies")).toBe(2);
    expect(most(run, "inits")).toBe(1);
    expect(lines).toContain("wave 1: chant's step plans and applies up to 2 roots at once (--parallelism), with their inits one at a time on the wave's provider cache");
  });

  it("plans up to the config's parallelism key at once too", async () => {
    const { work, bin, run } = wave(roots);
    writeFileSync(join(work, "terragucci.yml"), "parallelism: 3\n");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    expect(await applyWave(work, { wave: 1, layers: [roots], binary: bin, gate: "never", env: process.env }), lines.join("\n")).toBe(0);
    expect(most(run)).toBe(3);
    expect(most(run, "inits")).toBe(1);
    expect(lines).toContain("wave 1: chant's step plans and applies up to 3 roots at once (terragucci.yml), with their inits one at a time on the wave's provider cache");
  });

  it("runs before-plan hooks and a pinned install side by side and reports the same wave as one root at a time", { timeout: 60_000 }, async () => {
    // Two roots pin the same release the job's binary does not carry: it is installed once, however many roots ask for it at once.
    const both = ["p1", "p2", "p3"];
    const mark = `touch "$RUN/hook.$(basename "$PWD")"; ls "$RUN" | grep -c '^hook\\.' >> "$RUN/hooks"; sleep 0.3; mv "$RUN/hook.$(basename "$PWD")" "$RUN/hooked.$(basename "$PWD")"`;
    const wave1 = (parallelism: number) => {
      const { work, bin, run } = wave(both);
      for (const r of both.slice(0, 2)) writeFileSync(join(work, r, ".opentofu-version"), "1.9.9\n");
      writeFileSync(join(work, "chant.workspace.json"), `${JSON.stringify({ name: "t", schema: 1, minReader: "0.102.0", members: [], ci: { hooks: { before: { plan: [{ name: "mark", command: ["sh", "-c", mark], perRun: true }] } } } }, null, 2)}\n`);
      git(work, "add", "-A");
      // ci.hooks are read at base: the wave's commit sits on top of the one that declares them.
      git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--amend", "-m", "one");
      git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "two");
      git(work, "push", "-q", "-f", "origin", "main");
      let installs = 0;
      const installer = async (_tool: string, version: string): Promise<string> => {
        installs++;
        await new Promise((r) => setTimeout(r, 200));
        const dir = join(run, `install-${version}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "tofu"), COUNTING, { mode: 0o755 });
        return dir;
      };
      return { work, bin, run, parallelism, installer, installs: () => installs };
    };
    const outcome = async (w: ReturnType<typeof wave1>) => {
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
      expect(await applyWave(w.work, { wave: 1, layers: [both], binary: w.bin, gate: "never", env: process.env, parallelism: w.parallelism, installer: w.installer as never }), lines.join("\n")).toBe(0);
      const report = JSON.parse(readFileSync(join(w.work, "terragucci-report", "report.json"), "utf-8"));
      const wave = report.waves[0];
      return {
        wave: { roots: wave.roots, set_digest: wave.set_digest, approval: wave.approval, outcomes: wave.outcomes },
        roots: (report.roots as { path: string; plan_digest: string | null; binary?: unknown; steps?: { when: string }[] }[]).map((r) => ({ path: r.path, plan_digest: r.plan_digest, binary: r.binary, steps: r.steps?.map((s) => s.when) })),
      };
    };
    // Each wave sets $RUN to its own directory, so each runs before the next is set up.
    const serial = wave1(1);
    const one = await outcome(serial);
    const side = wave1(2);
    const two = await outcome(side);
    expect(two).toEqual(one);
    expect(one.wave.set_digest).toMatch(/\S/);
    expect(one.roots.map((r) => r.path)).toEqual(both);
    expect(one.roots.every((r) => r.plan_digest)).toBe(true);
    expect(one.roots.map((r) => r.steps)).toEqual(both.map(() => ["before-plan"]));
    expect(one.roots.map((r) => (r.binary as { version?: string }).version)).toEqual(["1.9.9", "1.9.9", "1.8.0"]);
    // The roots overlapped, their hooks too, and their inits took turns.
    expect(most(serial.run)).toBe(1);
    expect(most(side.run)).toBe(2);
    expect(most(side.run, "hooks")).toBe(2);
    expect(most(side.run, "inits")).toBe(1);
    expect(side.installs()).toBe(1);
    for (const r of both) expect(existsSync(join(side.run, `hooked.${r}`))).toBe(true);
  });
});

describe("a wave split across jobs", () => {
  afterEach(() => vi.restoreAllMocks());

  const roots = ["a", "b", "c"];
  const create = (v: string) => JSON.stringify({ resource_changes: [{ address: "terraform_data.x", mode: "managed", type: "terraform_data", name: "x", change: { actions: ["create"], before: null, after: { input: v }, after_unknown: {} } }] });

  function setup(): { work: string; origin: string; bin: string; log: string; plans: string } {
    const dir = tmp("tg-split-");
    const origin = join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", origin);
    const work = join(dir, "work");
    for (const r of roots) mkdirSync(join(work, r), { recursive: true });
    git(work, "init", "-q", "-b", "main");
    git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
    git(work, "remote", "add", "origin", origin);
    git(work, "push", "-q", "origin", "main");
    acceptAll(origin, work);
    const plans = join(dir, "plans");
    mkdirSync(plans);
    for (const r of roots) writeFileSync(join(plans, `${r}.json`), create(r));
    const bin = join(dir, "tofu");
    writeFileSync(bin, FAKE);
    chmodSync(bin, 0o755);
    vi.stubEnv("PLANS", plans);
    vi.stubEnv("LOG", join(dir, "apply.log"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    return { work, origin, bin, log: join(dir, "apply.log"), plans };
  }
  const applied = (log: string): string[] => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n").map((l) => l.replace("applied ", "")).sort() : []);
  const opts = (bin: string, extra: Record<string, unknown> = {}) => ({ wave: 1, layers: [roots], binary: bin, gate: "always" as const, env: {}, shares: 2, ...extra });

  function approveWave(origin: string, at: number): void {
    const digest = parseLedger(git(origin, "show", "chant/lifecycle:_gates/tf-apply.jsonl")).pending[0]!.planDigest!;
    const clone = join(tmp("tg-approve-"), "l");
    execFileSync("git", ["clone", "-q", "-b", "chant/lifecycle", origin, clone]);
    const file = join(clone, "_gates/tf-apply.jsonl");
    writeFileSync(file, `${readFileSync(file, "utf-8").replace(/\n$/, "")}\n${JSON.stringify({ version: 1, kind: "resolution", op: "tf-apply", gate: "wave-1", resolvedBy: "alice", timestamp: T(at), planDigest: digest })}`);
    git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "approve");
    git(clone, "push", "-q", "origin", "chant/lifecycle");
  }

  it("decides the wave under one gate in its own job, and each share applies only its own roots, under that one approval", async () => {
    const { work, origin, bin, log } = setup();
    // The wave waits at its gate: one pending fact for the whole wave, no decision, nothing applied.
    expect(await applyWave(work, { ...opts(bin), now: T(1) })).toBe(3);
    expect(existsSync(join(work, decidedPath(1)))).toBe(false);
    const pending = parseLedger(git(origin, "show", "chant/lifecycle:_gates/tf-apply.jsonl")).pending;
    expect(pending).toHaveLength(1);
    expect(pending[0].members!.map((m) => m.member)).toEqual(roots);
    approveWave(origin, 2);
    // Approved, the wave's job records the approval used once, hands chant's decision (every root's digest) to its shares and applies nothing.
    expect(await applyWave(work, { ...opts(bin), now: T(3) })).toBe(0);
    expect(applied(log)).toEqual([]);
    const decision = JSON.parse(readFileSync(join(work, decidedPath(1)), "utf-8"));
    expect(decision).toMatchObject({ wave: 1, gate: "wave-1", digest: pending[0].planDigest, status: "approved" });
    expect(decision.members.map((m: { member: string }) => m.member)).toEqual(roots);
    const used = () => readApplied(git(origin, "show", `chant/lifecycle:${APPLIED_PATH}`));
    expect(used()).toHaveLength(1);
    // Each share applies its roots alone (sorted, cut into contiguous shares), reads no gate and records nothing more.
    expect(await applyWave(work, { ...opts(bin), share: 1, now: T(4) })).toBe(0);
    expect(applied(log)).toEqual(["a", "b"]);
    const report = JSON.parse(readFileSync(join(work, "terragucci-report", "report.json"), "utf-8"));
    expect(report.run).toMatchObject({ wave: 1, share: 1 });
    expect(report.waves[0]).toMatchObject({ roots: ["a", "b"], set_digest: pending[0].planDigest, approval: "approved" });
    expect(await applyWave(work, { ...opts(bin), share: 2, now: T(5) })).toBe(0);
    expect(applied(log)).toEqual(["a", "b", "c"]);
    expect(used()).toHaveLength(1);
    expect(parseLedger(git(origin, "show", "chant/lifecycle:_gates/tf-apply.jsonl")).pending).toHaveLength(1);
  });

  it("a share whose plans moved since its wave decided applies nothing, names the root and exits 4", async () => {
    const { work, bin, log, plans } = setup();
    expect(await applyWave(work, { ...opts(bin, { gate: "never" }), now: T(1) })).toBe(0);
    writeFileSync(join(plans, "b.json"), create("moved"));
    const outcome = join(work, "..", "outcome");
    expect(await applyWave(work, { ...opts(bin, { gate: "never", env: { TG_OUTCOME: outcome } }), share: 1, now: T(2) })).toBe(4);
    // chant applies the share's runs whose plans did not move, and refuses the one that did.
    expect(applied(log)).toEqual(["a"]);
    expect(readFileSync(outcome, "utf-8")).toBe("wave 1 share 1 changed since the wave decided: b");
    // The other share's plans did not move, so it applies.
    expect(await applyWave(work, { ...opts(bin, { gate: "never" }), share: 2, now: T(3) })).toBe(0);
    expect(applied(log)).toEqual(["a", "c"]);
  });

  it("a share applies nothing without its wave's decision", async () => {
    const { work, bin, log } = setup();
    await expect(applyWave(work, { ...opts(bin, { gate: "never" }), share: 1 })).rejects.toThrow(/the wave's own job writes it before its shares run/);
    expect(applied(log)).toEqual([]);
  });

  // chant's step plans a share's roots again and applies their saved plans, which change nothing.
  it("a share of a wave whose plans change nothing applies only its own roots' plans, which change nothing", async () => {
    const { work, bin, log, plans } = setup();
    for (const r of roots) writeFileSync(join(plans, `${r}.json`), JSON.stringify({ resource_changes: [] }));
    expect(await applyWave(work, { ...opts(bin, { gate: "never" }), now: T(1) })).toBe(0);
    expect(JSON.parse(readFileSync(join(work, decidedPath(1)), "utf-8"))).toMatchObject({ status: "not-required" });
    expect(await applyWave(work, { ...opts(bin, { gate: "never" }), share: 2 })).toBe(0);
    expect(applied(log)).toEqual(["c"]);
  });

  it("a wave of one root, or one job, applies in its own job as before", async () => {
    const { work, bin, log } = setup();
    expect(await applyWave(work, { ...opts(bin, { gate: "never", shares: 1 }), now: T(1) })).toBe(0);
    expect(applied(log)).toEqual(roots);
    expect(existsSync(join(work, decidedPath(1)))).toBe(false);
  });

  it("refuses --share without --shares, and a share past --shares", async () => {
    const { work, bin } = setup();
    await expect(applyWave(work, { ...opts(bin), shares: undefined, share: 1 })).rejects.toThrow("--share must be a share number from 1 to --shares");
    await expect(applyWave(work, { ...opts(bin), share: 3 })).rejects.toThrow("--share must be a share number from 1 to --shares");
  });
});
