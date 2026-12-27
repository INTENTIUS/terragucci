import { CHECKOUT } from "../src/action-pins";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseYAML } from "@intentius/chant/yaml";
import { livePrEnvironments, parsePrEnvRecords, type PrEnvRecord } from "@intentius/chant/components/pr-environment";
import {
  EPHEMERAL_RECORDS,
  ephemeralCheck,
  ephemeralDown,
  ephemeralLedger,
  ephemeralSweep,
  ephemeralUp,
  LEGACY_EPHEMERAL_DONE,
  legacyRecords,
  readLive,
  updateList,
} from "../src/ephemeral";
import { validateConfig, type ForgeName } from "../src/config";
import { renderPipeline } from "../src/render";
import { ledgerEntries, PR_ENV_RECORDS_FILE } from "../src/report/audit";
import { gateLedgerLinesFromLog } from "@intentius/chant/lifecycle/gate-audit";
import { buildEstate, renderEstateHtml } from "../src/report/estate";
import type { Fetch } from "../src/forge";
import { driftOp, git, tmp, write } from "./helpers";

const T = (m: number): string => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
const body = (text: string): Record<string, any> => parseYAML(text.split("\n").filter((l) => !l.startsWith("#")).join("\n")) as Record<string, any>;

describe("the live copies", () => {
  const legacy = (r: Record<string, unknown>): string => JSON.stringify({ version: 1, kind: "ephemeral-apply", op: "tf-ephemeral", gate: "pr-1", pr: 1, suffix: "pr-1", roots: [{ root: "a", location: "s3://b/a-pr-1.tfstate", result: "applied" }], planDigest: "d", by: "x", timestamp: T(0), result: "applied", commit: "c1", expiresAt: T(60), ...r });

  it("the records terragucci kept before chant ran the copies read as chant's: an apply is live, a destroy of every root ends it, and one that failed leaves it live", () => {
    const text = [
      legacy({}),
      legacy({ pr: 2, gate: "pr-2", suffix: "pr-2", approvedBy: "alice" }),
      legacy({ timestamp: T(10), commit: "c2", expiresAt: T(70) }),
      legacy({ pr: 2, kind: "ephemeral-destroy", result: "failed", reason: "closed", roots: [{ root: "a", location: "x", result: "failed" }] }),
      "not json",
      '{"version":2}',
    ].join("\n");
    const records = legacyRecords(text);
    expect(records).toHaveLength(4);
    expect(records[1]).toMatchObject({ kind: "up", env: "pr-2", marker: { stack: "terragucci", env: "pr-2" }, components: ["a"], locations: { a: "s3://b/a-pr-1.tfstate" }, approvedBy: ["alice"], releaseTarget: false });
    const live = livePrEnvironments(records);
    expect(live.get("pr-1")).toMatchObject({ commit: "c2", expiresAt: T(70), components: ["a"] });
    expect(live.get("pr-2")).toMatchObject({ teardownIncomplete: true });
    expect(livePrEnvironments(legacyRecords(`${text}\n${legacy({ pr: 2, kind: "ephemeral-destroy", result: "destroyed", reason: "expired" })}`)).has("pr-2")).toBe(false);
  });

  it("the bucket's list replaces one pull request's row and drops it once destroyed", () => {
    const row = { pull_request: 4, suffix: "pr-4", roots: [], commit: "c", applied: T(0), expires: T(60), status: "live" as const };
    const one = updateList(undefined, "p", 4, row, T(1));
    expect(one).toMatchObject({ schema: "terragucci.ephemeral/v1", project: "p", environments: [row] });
    const two = updateList(JSON.stringify(one), "p", 2, { ...row, pull_request: 2 }, T(2));
    expect(two.environments.map((r) => r.pull_request)).toEqual([2, 4]);
    expect(updateList(JSON.stringify(two), "p", 4, undefined, T(3)).environments.map((r) => r.pull_request)).toEqual([2]);
  });
});

// The binary: logs each call, writes the plan file as "<root>-<create|destroy>", and shows the matching plan.
const FAKE = `#!/usr/bin/env bash
dir="\${1#-chdir=}"; root="$(basename "$dir")"
echo "$root $*" >> "$ARGS"
case "$2" in
  init) [ -n "\${FAIL_INIT:-}" ] && { echo "init broke"; exit 1; } ;;
  plan) kind=create; for a in "$@"; do [ "$a" = -destroy ] && kind=destroy; done
        for a in "$@"; do case "$a" in -out=*) echo "$root-$kind" > "\${a#-out=}" ;; esac; done; echo "Plan: 1" ;;
  show) cat "$PLANS/$(cat "\${@: -1}").json" ;;
  apply) echo "$(cat "\${@: -1}")" >> "$LOG"; [ -n "\${FAIL_APPLY:-}" ] && exit 1 ;;
esac
exit 0
`;

// Terragrunt: --version fails (discovery walks the files); `run --working-dir <unit> -- init` records the
// backend the unit's key gives, as root.hcl reads the suffix (TG_NO_SUFFIX: it does not), then runs the binary.
const FAKE_TG = `#!/usr/bin/env bash
[ "$1" = run ] || exit 1
while [ "$1" != --working-dir ]; do shift; done; unit="$2"
while [ "$1" != -- ]; do shift; done; shift
cd "$unit" || exit 1
suffix="\${TERRAGUCCI_EPHEMERAL_SUFFIX:-}"; [ -n "\${TG_NO_SUFFIX:-}" ] && suffix=""
echo "$unit \${TERRAGUCCI_EPHEMERAL_SUFFIX:-}" >> "$(dirname "$LOG")/tg.log"
mkdir -p .terraform
printf '{"backend":{"type":"s3","config":{"bucket":"state","key":"x/%s/terraform%s.tfstate"}}}' "$unit" "$suffix" > .terraform/terraform.tfstate
exec "$TG_TF_PATH" -chdir="$PWD" "$@"
`;

const change = (action: "create" | "delete") =>
  JSON.stringify({ resource_changes: [{ address: "terraform_data.x", mode: "managed", type: "terraform_data", name: "x", change: { actions: [action], before: action === "delete" ? { input: "1" } : null, after: action === "create" ? { input: "1" } : null, after_unknown: {} } }] });

describe("a pull request's copy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function setup(config: string): { work: string; origin: string; bin: string; log: string; args: string; head: string; out: string[] } {
    const dir = tmp("tg-eph-");
    const origin = join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", origin);
    const work = join(dir, "work");
    write(work, {
      "terragucci.yml": config,
      "preview/app/main.tf": 'terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "x/preview/app.tfstate"\n  }\n}\n',
      "preview/net/main.tf": 'terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "x/preview/net.tfstate"\n  }\n}\n',
      "prod/app/main.tf": 'terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "x/prod/app.tfstate"\n  }\n}\n',
    });
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "one");
    git(work, "remote", "add", "origin", origin);
    git(work, "push", "-q", "origin", "main");
    // The pull request's head: a commit only origin's pull request ref holds.
    git(work, "checkout", "-q", "-b", "change");
    write(work, { "preview/app/rev.txt": "2\n" });
    git(work, "add", "-A");
    git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change");
    const head = git(work, "rev-parse", "HEAD").trim();
    git(work, "push", "-q", "origin", "HEAD:refs/pull/7/head");
    git(work, "checkout", "-q", "main");
    git(work, "branch", "-q", "-D", "change");
    const plans = join(dir, "plans");
    write(plans, { "app-create.json": change("create"), "net-create.json": change("create"), "app-destroy.json": change("delete"), "net-destroy.json": change("delete") });
    const bin = join(dir, "tofu");
    writeFileSync(bin, FAKE);
    chmodSync(bin, 0o755);
    vi.stubEnv("PLANS", plans);
    vi.stubEnv("LOG", join(dir, "apply.log"));
    vi.stubEnv("ARGS", join(dir, "args.log"));
    const out: string[] = [];
    return { work, origin, bin, log: join(dir, "apply.log"), args: join(dir, "args.log"), head, out };
  }
  const lines = (f: string): string[] => (existsSync(f) ? readFileSync(f, "utf-8").trim().split("\n").filter(Boolean) : []);
  const fakeTerragrunt = (s: ReturnType<typeof setup>): string => {
    const f = join(s.log, "..", "terragrunt");
    writeFileSync(f, FAKE_TG);
    chmodSync(f, 0o755);
    return f;
  };
  const done = (origin: string): PrEnvRecord[] => parsePrEnvRecords(git(origin, "show", `chant/lifecycle:${EPHEMERAL_RECORDS}`));
  /** The digest the up printed the approve command for, newest first. */
  const digestOf = (s: ReturnType<typeof setup>): string => {
    const line = [...s.out].reverse().find((l) => l.includes("terragucci approve ephemeral"));
    if (!line) throw new Error(`no approve command in:\n${s.out.join("\n")}`);
    return line.trim().split(" --plan ")[1]!.split(" ")[0]!;
  };
  /** A checkout of origin's chant/lifecycle, or of a new one when origin has none yet. */
  const lifecycleClone = (origin: string): string => {
    const clone = tmp("tg-eph-lifecycle-");
    git(clone, "init", "-q");
    git(clone, "remote", "add", "origin", origin);
    if (git(origin, "branch", "--list", "chant/lifecycle").trim()) {
      git(clone, "fetch", "-q", "origin", "chant/lifecycle");
      git(clone, "checkout", "-q", "-b", "chant/lifecycle", "FETCH_HEAD");
    } else git(clone, "checkout", "-q", "--orphan", "chant/lifecycle");
    return clone;
  };
  /** An approval of `digest` at the copy's gate, as chant approve writes it. */
  const approve = (s: ReturnType<typeof setup>, pr: number, digest: string, by = "alice"): void => {
    // The first wait writes nothing to chant/lifecycle, so the approval may be its first commit.
    const clone = lifecycleClone(s.origin);
    const file = join(clone, ephemeralLedger(pr));
    const was = existsSync(file) ? readFileSync(file, "utf-8") : "";
    write(clone, { [ephemeralLedger(pr)]: `${was}${JSON.stringify({ version: 1, kind: "resolution", op: `pr-${pr}`, gate: "pr-env", resolvedBy: by, timestamp: new Date().toISOString(), planDigest: digest })}\n` });
    git(clone, "add", "-A");
    git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "approve");
    git(clone, "push", "-q", "origin", "chant/lifecycle");
  };
  /** Up, which waits at the gate; the approval of what it planned; up again, which applies. */
  const upApproved = async (s: ReturnType<typeof setup>, o: Parameters<typeof ephemeralUp>[1]): Promise<number> => {
    const first = await ephemeralUp(s.work, o);
    if (first !== 3) return first;
    approve(s, o.pr, digestOf(s));
    return ephemeralUp(s.work, o);
  };
  const opts = (s: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) => ({ binary: s.bin, env: { ...process.env, GITHUB_ACTOR: "dev" }, log: (l: string) => s.out.push(l), ...extra });

  it("applies the head's copy of the ephemeral roots under suffixed keys once approved, records it with its expiry, and a close destroys it through a planned destroy", async () => {
    const s = setup('gate: never\nephemeral:\n  roots: ["preview/*"]\n  ttl: 2h\n');
    // chant's gate holds every copy that changes something, whatever gate says for the waves.
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, now: T(0) })).toBe(3);
    expect(lines(s.log)).toEqual([]);
    approve(s, 7, digestOf(s));
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, now: T(0) })).toBe(0);
    // preview/* only, each initialised under its own key with -pr-7, never prod/app and never the root's own key.
    const inits = lines(s.args).filter((l) => l.includes(" init "));
    expect(inits.map((l) => l.split(" ")[0]).sort()).toEqual(["app", "app", "net", "net"]);
    expect(inits.find((l) => l.startsWith("app"))).toContain("-backend-config=key=x/preview/app-pr-7.tfstate");
    expect(lines(s.args).some((l) => l.includes("prod"))).toBe(false);
    expect(lines(s.log)).toEqual(["app-create", "net-create"]);
    const [applied] = done(s.origin);
    expect(applied).toMatchObject({ kind: "up", pr: 7, env: "pr-7", marker: { stack: "terragucci", env: "pr-7" }, result: "applied", commit: s.head, by: "dev", expiresAt: T(120), approvedBy: ["alice"], releaseTarget: false });
    expect(Object.values(applied.locations ?? {}).sort()).toEqual(["s3://state/x/preview/app-pr-7.tfstate", "s3://state/x/preview/net-pr-7.tfstate"]);
    expect([...readLive(s.work).keys()]).toEqual([7]);

    expect(await ephemeralDown(s.work, { ...opts(s), pr: 7, reason: "closed", now: T(5) })).toBe(0);
    expect(lines(s.log).slice(2)).toEqual(["net-destroy", "app-destroy"]);
    expect(lines(s.args).filter((l) => l.includes(" plan ")).slice(4).every((l) => l.includes("-destroy"))).toBe(true);
    const destroyed = done(s.origin)[1];
    expect(destroyed).toMatchObject({ kind: "down", pr: 7, reason: "closed", result: "destroyed", commit: s.head, outcomes: { deleted: 2, failed: 0 } });
    expect(readLive(s.work).size).toBe(0);
    // A second close finds nothing to destroy and records nothing.
    expect(await ephemeralDown(s.work, { ...opts(s), pr: 7, reason: "closed", now: T(6) })).toBe(0);
    expect(done(s.origin)).toHaveLength(2);
    expect(s.out.join("\n")).toContain("pull request 7 has no live ephemeral copy");

    // The audit trail lists the apply and the destroy from the record.
    const log = git(s.origin, "log", "-p", "--unified=0", "--reverse", "--format=%x1e%H%x1f%an%x1f%aI", "chant/lifecycle", "--", PR_ENV_RECORDS_FILE);
    const entries = ledgerEntries("host/o/r", PR_ENV_RECORDS_FILE, gateLedgerLinesFromLog(log));
    expect(entries.map((e) => [e.kind, e.what, e.result, e.detail?.reason])).toEqual([["ephemeral-apply", "pr-7", "applied", undefined], ["ephemeral-destroy", "pr-7", "destroyed", "closed"]]);
    expect(entries[0]).toMatchObject({ digest: applied.planDigest, detail: { approved_by: "alice", roots: [{ root: "preview/app", location: "s3://state/x/preview/app-pr-7.tfstate" }, { root: "preview/net", location: "s3://state/x/preview/net-pr-7.tfstate" }] } });
  });

  it("waits at chant's pr-env gate without a pending fact, takes no approval of another digest, and applies once its digest is approved", async () => {
    const s = setup('gate: always\nephemeral:\n  roots: ["preview/app"]\n');
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, now: T(0) })).toBe(3);
    expect(lines(s.log)).toEqual([]);
    const digest = digestOf(s);
    expect(digest).toMatch(/sha256/);
    expect(s.out.join("\n")).toContain(`terragucci approve ephemeral 7 --plan ${digest}`);
    // Nothing was written: chant's pr-env keeps no pending fact, and nothing applied, so no record.
    expect(git(s.origin, "branch", "--list", "chant/lifecycle").trim()).toBe("");
    approve(s, 7, "jcs1-sha256:" + "0".repeat(64), "mallory");
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, now: T(1) })).toBe(3);
    expect(s.out.join("\n")).toContain("an approval stands for another digest");
    expect(lines(s.log)).toEqual([]);
    approve(s, 7, digest);
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, now: T(2) })).toBe(0);
    expect(lines(s.log)).toEqual(["app-create"]);
    expect(done(s.origin)[0]).toMatchObject({ approvedBy: ["alice"], expiresAt: T(2 + 24 * 60) });
  });

  it("plans in one job, checks in another and applies in a third, and the approval names the head commit with its plan", async () => {
    const s = setup('ephemeral:\n  roots: ["preview/app"]\n');
    const report = join(s.log, "..", "handed", "plan.json");
    const answer = join(s.log, "..", "answer.env");
    const plan = () => ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, planOnly: true, report, now: T(0) });
    const check = (head = s.head) => ephemeralCheck(s.work, { ...opts(s), pr: 7, head, report, out: answer });
    // The plan job made its plan, so it passes; the check is what waits.
    expect(await plan()).toBe(0);
    expect(lines(s.log)).toEqual([]);
    const handed = JSON.parse(readFileSync(report, "utf-8"));
    expect(handed).toMatchObject({ status: "waiting", head: s.head });
    const digest = digestOf(s);
    expect(digest).toBe(handed.approvalDigest);
    expect(digest).not.toBe(handed.digest);
    expect(await check()).toBe(3);
    expect(readFileSync(answer, "utf-8")).toBe("CHANT_PR_ENV_APPROVED=false\n");
    expect(s.out.join("\n")).toContain("Then run the pull request's failed ephemeral-check job again.");
    // An approval of the plan's digest alone does not count, nor one of this head for another.
    approve(s, 7, handed.digest);
    expect(await check()).toBe(3);
    approve(s, 7, digest);
    expect(await check("f".repeat(40))).toBe(3);
    expect(await check()).toBe(0);
    expect(readFileSync(answer, "utf-8")).toBe("CHANT_PR_ENV_APPROVED=true\n");
    expect(done.bind(null, s.origin)).toThrow();
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, now: T(1) })).toBe(0);
    expect(lines(s.log)).toEqual(["app-create"]);
    expect(done(s.origin)[0]).toMatchObject({ approvedBy: ["alice"], planDigest: handed.digest });
    // No report handed on: nothing is approved, and the check fails.
    expect(await ephemeralCheck(s.work, { ...opts(s), pr: 7, head: s.head, report: `${report}.gone`, out: answer })).toBe(1);
    expect(readFileSync(answer, "utf-8")).toBe("CHANT_PR_ENV_APPROVED=false\n");
  });

  it("identity: apply keeps the approval of the plan's digest alone, in one job", async () => {
    const s = setup('ephemeral:\n  roots: ["preview/app"]\n  identity: apply\n');
    const report = join(s.log, "..", "up.json");
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, report, now: T(0) })).toBe(3);
    const handed = JSON.parse(readFileSync(report, "utf-8"));
    expect(handed.approvalDigest).toBeUndefined();
    expect(digestOf(s)).toBe(handed.digest);
    approve(s, 7, handed.digest);
    expect(await ephemeralUp(s.work, { ...opts(s), pr: 7, head: s.head, now: T(1) })).toBe(0);
    expect(lines(s.log)).toEqual(["app-create"]);
  });

  it("destroys a copy terragucci applied before chant ran the copies, from the records it kept then", async () => {
    const s = setup('gate: never\nephemeral:\n  roots: ["preview/app"]\n');
    const legacy = { version: 1, kind: "ephemeral-apply", op: "tf-ephemeral", gate: "pr-7", pr: 7, suffix: "pr-7", roots: [{ root: "preview/app", location: "s3://state/x/preview/app-pr-7.tfstate", result: "applied" }], planDigest: "d", by: "dev", timestamp: T(0), result: "applied", commit: s.head, expiresAt: T(60) };
    const clone = lifecycleClone(s.origin);
    write(clone, { [LEGACY_EPHEMERAL_DONE]: `${JSON.stringify(legacy)}\n` });
    git(clone, "add", "-A");
    git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "legacy");
    git(clone, "push", "-q", "origin", "chant/lifecycle");
    expect(readLive(s.work).get(7)).toMatchObject({ commit: s.head, components: ["preview/app"] });
    expect(await ephemeralDown(s.work, { ...opts(s), pr: 7, reason: "closed", now: T(5) })).toBe(0);
    expect(lines(s.log)).toEqual(["app-destroy"]);
    expect(done(s.origin)).toEqual([expect.objectContaining({ kind: "down", pr: 7, result: "destroyed", reason: "closed" })]);
    expect(readLive(s.work).size).toBe(0);
  });

  it("the sweep destroys a copy whose TTL passed, and one whose pull request closed, and leaves the rest", async () => {
    const s = setup('gate: never\nephemeral:\n  roots: ["preview/app"]\n  ttl: 30m\n');
    expect(await upApproved(s, { ...opts(s), pr: 7, head: s.head, now: T(0) })).toBe(0);
    vi.stubEnv("TG_TOKEN", "t");
    const states: Record<number, string> = { 7: "open" };
    const fetchFn: Fetch = async (url) => {
      const body = { state: states[Number(url.split("/").pop())] };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    };
    const env = { ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_SERVER_URL: "https://github.example", TG_TOKEN: "t" };
    expect(await ephemeralSweep(s.work, { ...opts(s), env, fetch: fetchFn, now: T(10) })).toBe(0);
    expect(readLive(s.work).has(7)).toBe(true);
    expect(s.out.join("\n")).toContain(`pr-env sweep: pr-7 stays; it expires ${T(30)}`);
    expect(await ephemeralSweep(s.work, { ...opts(s), env, fetch: fetchFn, now: T(31) })).toBe(0);
    expect(readLive(s.work).has(7)).toBe(false);
    expect(done(s.origin)[1]).toMatchObject({ kind: "down", reason: "expired", by: "terragucci" });
    // Up again (the approval of the same plans still stands), then the forge says the pull request closed.
    expect(await upApproved(s, { ...opts(s), pr: 7, head: s.head, now: T(40) })).toBe(0);
    states[7] = "closed";
    expect(await ephemeralSweep(s.work, { ...opts(s), env, fetch: fetchFn, now: T(41) })).toBe(0);
    expect(done(s.origin)[3]).toMatchObject({ kind: "down", reason: "closed" });
  });

  it("a destroy that fails leaves the copy live for the next sweep", async () => {
    const s = setup('gate: never\nephemeral:\n  roots: ["preview/app"]\n');
    expect(await upApproved(s, { ...opts(s), pr: 7, head: s.head, now: T(0) })).toBe(0);
    vi.stubEnv("FAIL_APPLY", "1");
    expect(await ephemeralDown(s.work, { ...opts(s, { env: { ...process.env } }), pr: 7, reason: "closed", now: T(1) })).toBe(1);
    expect(done(s.origin)[1]).toMatchObject({ kind: "down", result: "incomplete", outcomes: { failed: 1 } });
    expect(readLive(s.work).get(7)).toMatchObject({ teardownIncomplete: true });
  });

  it("is a config error where no copy can be made: no ephemeral roots", async () => {
    const none = setup("gate: never\n");
    await expect(ephemeralUp(none.work, { ...opts(none), pr: 7, head: none.head })).rejects.toThrow(/names no ephemeral roots/);
  });

  it("with synth, runs the command in the head's checkout before it finds the roots, and again in the applied commit's before a destroy", async () => {
    // The command writes out/stacks/app/cdk.tf.json from app.txt; git holds neither out/ nor a root.
    const synth = "mkdir -p out/stacks/app && echo synth >> \"$SYNTH_LOG\" && printf '{\"terraform\":{\"backend\":{\"s3\":{\"bucket\":\"state\",\"key\":\"x/app.tfstate\"}}}}' > out/stacks/app/cdk.tf.json";
    const s = setup(`gate: never\nsynth: ${JSON.stringify(synth)}\nephemeral:\n  roots: ["out/stacks/*"]\n`);
    const synthLog = join(s.log, "..", "synth.log");
    vi.stubEnv("SYNTH_LOG", synthLog);
    expect(await upApproved(s, { ...opts(s), pr: 7, head: s.head, now: T(0) })).toBe(0);
    expect(lines(synthLog)).toEqual(["synth", "synth"]);
    expect(lines(s.args).find((l) => l.includes(" init "))).toContain("-backend-config=key=x/app-pr-7.tfstate");
    expect(done(s.origin)[0]).toMatchObject({ components: ["out/stacks/app"], locations: { "out/stacks/app": "s3://state/x/app-pr-7.tfstate" } });
    expect(await ephemeralDown(s.work, { ...opts(s), pr: 7, reason: "closed", now: T(1) })).toBe(0);
    expect(lines(synthLog)).toEqual(["synth", "synth", "synth"]);
    expect(done(s.origin)[1]).toMatchObject({ result: "destroyed" });
    // A synth that fails copies nothing, and says so.
    const broken = setup('gate: never\nsynth: "exit 3"\nephemeral:\n  roots: ["out/stacks/*"]\n');
    expect(await ephemeralUp(broken.work, { ...opts(broken), pr: 7, head: broken.head, now: T(0) })).toBe(1);
    expect(broken.out.join("\n")).toContain("the synth command failed, so there are no roots to copy");
    expect(lines(broken.args)).toEqual([]);
  });

  it("in a Terragrunt repo, prepares each unit through Terragrunt with the suffix set, and refuses a unit whose key does not take it", async () => {
    const s = setup('gate: never\nterragrunt: {}\nephemeral:\n  roots: ["live/preview/*"]\n');
    const tgBin = fakeTerragrunt(s);
    git(s.work, "checkout", "-q", "-b", "units");
    write(s.work, {
      "root.hcl": `remote_state {\n  backend = "s3"\n  config = {\n    bucket = "state"\n    key    = "x/\${path_relative_to_include()}/terraform\${get_env("TERRAGUCCI_EPHEMERAL_SUFFIX", "")}.tfstate"\n  }\n}\n`,
      "live/preview/net/terragrunt.hcl": 'include "root" {\n  path = find_in_parent_folders("root.hcl")\n}\n',
      "live/preview/app/terragrunt.hcl": 'include "root" {\n  path = find_in_parent_folders("root.hcl")\n}\n\ndependency "net" {\n  config_path = "../net"\n}\n',
      "live/prod/app/terragrunt.hcl": 'include "root" {\n  path = find_in_parent_folders("root.hcl")\n}\n',
    });
    git(s.work, "add", "-A");
    git(s.work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "units");
    const head = git(s.work, "rev-parse", "HEAD").trim();
    git(s.work, "push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
    git(s.work, "push", "-q", "-f", "origin", "HEAD:main");
    const env = { ...process.env, GITHUB_ACTOR: "dev", TERRAGUCCI_TERRAGRUNT: tgBin };
    expect(await upApproved(s, { ...opts(s), env, pr: 7, head, now: T(0) })).toBe(0);
    // net before app, which reads it; never live/prod/app; each prepared with the suffix, and never given a -backend-config.
    const prepared = lines(join(s.log, "..", "tg.log"));
    expect(prepared).toEqual(["live/preview/net -pr-7", "live/preview/app -pr-7", "live/preview/net -pr-7", "live/preview/app -pr-7"]);
    expect(lines(s.args).some((l) => l.includes("-backend-config"))).toBe(false);
    expect(lines(s.log)).toEqual(["net-create", "app-create"]);
    expect(Object.values(done(s.origin)[0].locations ?? {})).toEqual(["s3://state/x/live/preview/net/terraform-pr-7.tfstate", "s3://state/x/live/preview/app/terraform-pr-7.tfstate"]);
    expect(await ephemeralDown(s.work, { ...opts(s), env, pr: 7, reason: "closed", now: T(1) })).toBe(0);
    expect(lines(s.log).slice(2)).toEqual(["app-destroy", "net-destroy"]);

    // A key that does not read the suffix: refused before anything plans, as a config error naming the file.
    write(s.work, { "root.hcl": 'remote_state {\n  backend = "s3"\n  config = {\n    bucket = "state"\n    key    = "x/${path_relative_to_include()}/terraform.tfstate"\n  }\n}\n' });
    git(s.work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "no suffix");
    const bare = git(s.work, "rev-parse", "HEAD").trim();
    git(s.work, "push", "-q", "-f", "origin", "HEAD:refs/pull/8/head");
    const before = lines(s.args).length;
    await expect(ephemeralUp(s.work, { ...opts(s), env, pr: 8, head: bare, now: T(2) })).rejects.toThrow(/ephemeral: the remote_state block in root.hcl does not read TERRAGUCCI_EPHEMERAL_SUFFIX, so a copy would plan at the unit's own key; make the remote_state block's key read the suffix/);
    expect(lines(s.args).length).toBe(before);
    // A key the file names but Terragrunt does not give the binary (the variable read elsewhere): refused once prepared.
    write(s.work, { "root.hcl": '# TERRAGUCCI_EPHEMERAL_SUFFIX is read nowhere\nremote_state {\n  backend = "s3"\n  config = {\n    bucket = "state"\n    key    = "x/${path_relative_to_include()}/terraform.tfstate"\n  }\n}\n' });
    git(s.work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "suffix in a comment");
    const comment = git(s.work, "rev-parse", "HEAD").trim();
    git(s.work, "push", "-q", "-f", "origin", "HEAD:refs/pull/9/head");
    const planned = lines(s.args).filter((l) => / (plan|apply) /.test(l)).length;
    await expect(ephemeralUp(s.work, { ...opts(s), env: { ...env, TG_NO_SUFFIX: "1" }, pr: 9, head: comment, now: T(3) })).rejects.toThrow(/live\/preview\/net: its s3 backend's key is x\/live\/preview\/net\/terraform\.tfstate as it was prepared, which is the root's own state, so its copy is refused/);
    expect(lines(s.args).filter((l) => / (plan|apply) /.test(l)).length).toBe(planned);
  });

  it("reads its settings from the base, never the pull request's own terragucci.yml", async () => {
    const s = setup('gate: never\nephemeral:\n  roots: ["preview/app"]\n');
    // The pull request widens ephemeral.roots in its own copy of the file; the base's still names preview/app alone.
    git(s.work, "checkout", "-q", "-b", "wider");
    write(s.work, { "terragucci.yml": 'gate: never\nephemeral:\n  roots: ["**"]\n' });
    expect(await upApproved(s, { ...opts(s), base: "main", pr: 7, head: s.head, now: T(0) })).toBe(0);
    expect(lines(s.log)).toEqual(["app-create"]);
  });
});

describe("ephemeral in terragucci.yml", () => {
  it("is checked by config check", () => {
    expect(validateConfig({ ephemeral: { roots: ["envs/preview/*"], ttl: "3d", sweep: 15 } }, "t")).toEqual({ ephemeral: { roots: ["envs/preview/*"], ttl: "3d", sweep: 15 } });
    expect(() => validateConfig({ ephemeral: ["a"] }, "t")).toThrow("config.ephemeral must be a map");
    expect(() => validateConfig({ ephemeral: { roots: [] } }, "t")).toThrow("config.ephemeral.roots must be a list of root globs");
    expect(() => validateConfig({ ephemeral: { roots: ["a"], ttl: "2w" } }, "t")).toThrow("config.ephemeral.ttl must be a duration");
    expect(() => validateConfig({ ephemeral: { roots: ["a"], sweep: 2 } }, "t")).toThrow("config.ephemeral.sweep must be a whole number of minutes from 5 to 60");
    expect(() => validateConfig({ ephemeral: { roots: ["a"], workspace: "x" } }, "t")).toThrow("config.ephemeral.workspace is not a setting");
    expect(validateConfig({ ephemeral: { roots: ["a"], identity: "apply" } }, "t")).toMatchObject({ ephemeral: { identity: "apply" } });
    expect(() => validateConfig({ ephemeral: { roots: ["a"], identity: "plan" } }, "t")).toThrow("config.ephemeral.identity must be plan-then-apply or apply");
    // Every binary and repo shape takes it: a Terragrunt repo and synth alike.
    expect(validateConfig({ terragrunt: { version: "1.1.0" }, ephemeral: { roots: ["a"] } }, "t")).toMatchObject({ ephemeral: { roots: ["a"] } });
    expect(validateConfig({ synth: "npx cdktn synth", ephemeral: { roots: ["a"] } }, "t")).toMatchObject({ synth: "npx cdktn synth" });
    expect(() => validateConfig({ forge: "gitlab", gitlab: { token: "protected" }, comments: "*/5 * * * *", ephemeral: { roots: ["a"] } }, "t")).toThrow("config.ephemeral: a merge request pipeline applies the copy");
  });
});

describe("the ephemeral jobs", () => {
  const tree = [["network"], ["preview/app"]];
  const pipeline = (forge: ForgeName, extra: Record<string, unknown> = {}) =>
    renderPipeline({ forge, binary: "tofu", version: "1.13.1", image: "img:1", layers: tree, env: {}, ephemeral: { sweep: 15 }, ...extra } as never);

  const oidcRoles = { plan_role: "arn:aws:iam::1:role/p", apply_role: "arn:aws:iam::1:role/a" };
  type J = { if?: string; needs?: string; permissions?: Record<string, string>; steps: { run?: string; uses?: string }[]; outputs?: Record<string, string>; "runs-on"?: unknown; tags?: unknown };
  const runOf = (j: J): string => j.steps.map((x) => x.run ?? "").join("\n");

  it.each(["github", "forgejo"] as const)("%s: a pull request's copy is planned with the plan role, checked with none, and applied with the apply role only once the check says it is approved", (forge) => {
    const jobs = body(pipeline(forge, { oidc: oidcRoles }).content).jobs as Record<string, J>;
    const here = "github.event_name == 'pull_request_target' && github.event.pull_request.head.repo.full_name == github.repository";
    const plan = jobs["ephemeral-plan"]!;
    expect(plan.if).toBe(`${here} && github.event.action != 'closed'`);
    // Forgejo has no per-job token scopes, so its jobs carry id-token alone.
    const allowed = (p: Record<string, string>): unknown => (forge === "github" ? p : p["id-token"] ? { "id-token": "write" } : undefined);
    expect(plan.permissions).toEqual(allowed({ contents: "read", "id-token": "write" }));
    expect(runOf(plan)).toContain("role/p");
    expect(runOf(plan)).not.toContain("role/a");
    expect(runOf(plan)).toContain('terragucci ephemeral up --plan-only --report .terragucci-ephemeral/plan.json --pr "$TG_PR" --head "$TG_SHA"');
    const check = jobs["ephemeral-check"]!;
    expect(check.needs).toBe("ephemeral-plan");
    expect(check.permissions).toEqual(allowed({ contents: "read" }));
    expect(runOf(check)).not.toMatch(/role\//);
    expect(check.outputs).toEqual({ CHANT_PR_ENV_APPROVED: "${{ steps.check.outputs.CHANT_PR_ENV_APPROVED }}" });
    const up = jobs.ephemeral!;
    expect(up.needs).toBe("ephemeral-check");
    expect(up.if).toBe("needs.ephemeral-check.outputs.CHANT_PR_ENV_APPROVED == 'true'");
    expect(up.permissions).toEqual(allowed({ contents: "write", "pull-requests": "read", "id-token": "write" }));
    expect(runOf(up)).toContain("role/a");
    expect(runOf(up)).not.toContain("role/p");
    expect(runOf(up)).not.toContain("ephemeral down");
    const down = jobs["ephemeral-down"]!;
    expect(down.if).toBe(`${here} && github.event.action == 'closed'`);
    expect(down.needs).toBeUndefined();
    expect(runOf(down)).toContain('terragucci ephemeral down --pr "$TG_PR" --reason closed');
    expect(runOf(down)).toContain("role/a");
  });

  it.each(["github", "forgejo"] as const)("%s, identity: apply: the default branch's workflow applies a pull request's copy and destroys it on close in one job, and a schedule sweeps", (forge) => {
    const rendered = pipeline(forge, { ephemeral: { sweep: 15, identity: "apply" }, oidc: oidcRoles });
    const doc = body(rendered.content);
    expect(doc.on.pull_request_target.types).toEqual(["opened", "reopened", "synchronize", "closed"]);
    const job = doc.jobs.ephemeral;
    expect(job.if).toBe("github.event_name == 'pull_request_target' && github.event.pull_request.head.repo.full_name == github.repository");
    expect(job.env).toMatchObject({ TG_PR: "${{ github.event.pull_request.number }}", TG_SHA: "${{ github.event.pull_request.head.sha }}", TG_ACTION: "${{ github.event.action }}" });
    const run = job.steps.map((x: { run?: string }) => x.run ?? "").join("\n");
    expect(run).toContain('terragucci ephemeral down --pr "$TG_PR" --reason closed');
    expect(run).toContain('terragucci ephemeral up --pr "$TG_PR" --head "$TG_SHA"');
    // The apply role, never the plan role.
    expect(run).toContain("arn:aws:iam::1:role/a");
    expect(run).not.toContain("arn:aws:iam::1:role/p");
    expect(job.steps[0].uses).toMatch(new RegExp(`${CHECKOUT}$`));
    expect(job.steps[0].with).toEqual({ "fetch-depth": 0 });
    const sweep = rendered.extra!.find((f) => f.path.endsWith("terragucci-ephemeral.yml"))!;
    expect(sweep.path).toBe(`.${forge}/workflows/terragucci-ephemeral.yml`);
    const sw = body(sweep.content);
    expect(sw.on.schedule).toEqual([{ cron: "*/15 * * * *" }]);
    expect(sw.jobs.sweep.steps.map((x: { run?: string }) => x.run ?? "").join("\n")).toContain("terragucci ephemeral sweep");
    expect(Object.keys(doc.jobs).filter((n) => n.startsWith("ephemeral"))).toEqual(["ephemeral"]);
    // The push's jobs do not run on the pull request's events.
    for (const [name, j] of Object.entries(doc.jobs as Record<string, { if?: string; needs?: unknown }>)) {
      if (name === "ephemeral") continue;
      expect(j.needs !== undefined || (j.if ?? "").includes("github.event_name"), name).toBe(true);
    }
  });

  it("on GitLab the merge request's pipeline applies its copy, and a schedule sweeps the expired and the closed", () => {
    const out = pipeline("gitlab", { drift: "0 6 * * *" });
    const doc = body(out.content);
    expect(doc.ephemeral.rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_SOURCE_PROJECT_PATH == $CI_PROJECT_PATH' }]);
    const script = JSON.stringify(doc.ephemeral.script);
    expect(script).toContain("terragucci ephemeral up --pr \\\"$CI_MERGE_REQUEST_IID\\\"");
    expect(script).toContain('--base \\"origin/${CI_DEFAULT_BRANCH}\\"');
    expect(doc["ephemeral-sweep"].rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "schedule" && $TERRAGUCCI_SCHEDULE == "ephemeral"' }]);
    expect(driftOp(out, "gitlab")!.job.rules[0].if).toContain('$TERRAGUCCI_SCHEDULE != "ephemeral"');
  });

  it("GitLab plans with the plan role, checks with none, and the apply job stops before its login unless the check answered yes", () => {
    const doc = body(pipeline("gitlab", { oidc: oidcRoles }).content);
    const text = (name: string): string => (doc[name].script as string[]).join("\n");
    expect(text("ephemeral-plan")).toContain("role/p");
    expect(text("ephemeral-plan")).not.toContain("role/a");
    expect(doc["ephemeral-plan"].id_tokens).toBeDefined();
    expect(doc["ephemeral-plan"].artifacts).toEqual({ when: "always", paths: [".terragucci-ephemeral/"] });
    expect(doc["ephemeral-check"].needs).toEqual(["ephemeral-plan"]);
    expect(doc["ephemeral-check"].id_tokens).toBeUndefined();
    expect(text("ephemeral-check")).not.toMatch(/role\//);
    expect(doc["ephemeral-check"].artifacts).toEqual({ reports: { dotenv: "terragucci-ephemeral-approved.env" } });
    expect(doc.ephemeral.needs).toEqual(["ephemeral-check"]);
    const up = text("ephemeral");
    expect(up.indexOf("no approved plan to apply")).toBeGreaterThan(-1);
    expect(up.indexOf("no approved plan to apply")).toBeLessThan(up.indexOf("role/a"));
    // identity: apply keeps the one job.
    const one = body(pipeline("gitlab", { oidc: oidcRoles, ephemeral: { sweep: 15, identity: "apply" } }).content);
    expect(Object.keys(one).filter((n) => n.startsWith("ephemeral"))).toEqual(["ephemeral", "ephemeral-sweep"]);
    expect(one.ephemeral.script.join("\n")).not.toContain("no approved plan");
  });

  it("the plan runs on the plan stage's runner, and the jobs that apply on the apply stage's", () => {
    const runner = { default: "any", plan: "ci", apply: "prod" };
    for (const forge of ["github", "forgejo", "gitlab"] as const) {
      const doc = body(pipeline(forge, { oidc: oidcRoles, runner }).content);
      const at = (name: string): unknown => { const j = (doc.jobs ?? doc)[name]; return j["runs-on"] ?? j.tags[0]; };
      expect([at("ephemeral-plan"), at("ephemeral-check"), at("ephemeral")], forge).toEqual(["ci", "any", "prod"]);
      if (forge !== "gitlab") expect(at("ephemeral-down")).toBe("prod");
    }
  });

  it("renders as before without it, renders in a Terragrunt repo and with synth, and is refused on GitLab with a protected token", () => {
    for (const forge of ["github", "forgejo", "gitlab"] as const) {
      const plain = pipeline(forge, { ephemeral: undefined });
      expect(plain.content).not.toContain("ephemeral");
      expect((plain.extra ?? []).some((f) => f.path.includes("ephemeral"))).toBe(false);
    }
    // Terragrunt: the job points Terragrunt's caches where every Terragrunt job does, and maps each unit to its apply role.
    const tg = { installs: [], version: "0.99.1", parallelism: 4, exclude: [], credentials: { "live/**": { plan: "arn:aws:iam::1:role/tp", apply: "arn:aws:iam::1:role/ta" } } };
    for (const forge of ["github", "forgejo"] as const) {
      const doc = body(pipeline(forge, { terragrunt: tg }).content);
      const run = doc.jobs.ephemeral.steps.map((x: { run?: string }) => x.run ?? "").join("\n");
      expect(run).toMatch(/export TG_DOWNLOAD_DIR=[\s\S]*TERRAGUCCI_PHASE=apply[\s\S]*terragucci ephemeral up/);
      expect(run).toContain("arn:aws:iam::1:role/ta");
      expect(run).not.toContain("arn:aws:iam::1:role/tp");
    }
    const gl = JSON.stringify(body(pipeline("gitlab", { terragrunt: tg }).content).ephemeral.script);
    expect(gl).toMatch(/TG_DOWNLOAD_DIR.*terragucci ephemeral up/);
    // synth: the job runs terragucci ephemeral, which runs the command in the head's checkout.
    expect(body(pipeline("github", { synth: "npx cdktn synth" }).content).jobs.ephemeral).toBeDefined();
    expect(() => pipeline("gitlab", { gitlabToken: "protected", comments: "*/5 * * * *" })).toThrow(/ephemeral: a merge request pipeline/);
  });
});

describe("the estate page", () => {
  it("lists each live ephemeral environment with its roots and expiry", () => {
    const list = updateList(undefined, "host/o/r", 7, { pull_request: 7, pull_request_url: "https://host/o/r/pulls/7", suffix: "pr-7", roots: [{ root: "preview/app", location: "s3://state/x/preview/app-pr-7.tfstate" }], commit: "abcdef1234567890", applied: T(0), expires: T(120), status: "live" }, T(0));
    const later = updateList(JSON.stringify(list), "host/o/r", 8, { ...list.environments[0], pull_request: 8, expires: T(10) }, T(0));
    const estate = buildEstate([{ project: "host/o/r", reports: [], ephemeral: later }], new Date(T(30)));
    expect(estate.totals.ephemeral).toBe(2);
    expect(estate.projects[0].ephemeral!.map((e) => e.pull_request)).toEqual([7, 8]);
    const html = renderEstateHtml(estate);
    expect(html).toContain('<h2 id="ephemeral">Ephemeral environments</h2>');
    expect(html).toMatch(/<tr data-pr="7">.*s3:\/\/state\/x\/preview\/app-pr-7\.tfstate.*in 1h 30m/);
    expect(html).toMatch(/<tr data-pr="8">.*expired .*the next sweep destroys it/);
    expect(renderEstateHtml(buildEstate([{ project: "host/o/r", reports: [] }], new Date(T(30))))).toContain("No pull request has a live ephemeral environment.");
  });
});
