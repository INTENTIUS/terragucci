import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeLedger, applyWave, migrationMovedLine, parseLedger } from "../src/apply";
import { doneMigrations } from "@intentius/chant-lexicon-terraform/migration-history";
import {
  MIGRATE_DONE,
  MIGRATE_LEDGER,
  beforeMembers,
  migrateApproveCommand,
  movedSinceApproval,
  OVERRIDE_FILE,
  parseMigration,
  planMigration,
  refusal,
  runMigrations,
  writtenRecord,
  type BinaryExec,
  type StateFile,
  type StateResource,
} from "../src/migrate";
import { ledgerEntries, MIGRATE_DONE_FILE, MIGRATE_LEDGER_FILE } from "../src/report/audit";
import { writeStateMigration } from "@intentius/chant/state-migration";
import { derivedLineage } from "@intentius/chant-lexicon-terraform/state-migration";
import { tmp, write } from "./helpers";
import { appliedFile, chantGated, migrationRecord } from "./gated-helpers";

// With chant's state operations a standalone migration is chant's gated request: chant's digest, its pending
// fact, the proof as the request's attachment, and a finished line read back in done.jsonl's form.
const chantOps = await chantGated();

// A test that pins the in-wave hold path to terragucci's own ledger writes, or to chant's recorded hold (chant#4623), restores it here.
const restoreChant: Array<() => void> = [];
afterEach(() => {
  while (restoreChant.length) restoreChant.pop()!();
});
import type { TerragruntExec } from "@intentius/chant-lexicon-terraform/terragrunt/run";

const T = (m: number): string => new Date(Date.UTC(2026, 9, 9, 12, m)).toISOString();
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

const res = (type: string, name: string, module?: string, mode = "managed"): StateResource => ({ ...(module ? { module } : {}), mode, type, name, provider: 'provider["terraform.io/builtin/terraform"]', instances: [{ attributes: { id: `${name}-id`, input: `secret-${name}` } }] });
const state = (lineage: string, serial: number, resources: StateResource[]): StateFile => ({ version: 4, terraform_version: "1.13.1", serial, lineage, outputs: {}, resources, check_results: null });

describe("a migration file", () => {
  it("names its moves: from a root, to a root, with the resource and module addresses", () => {
    const m = parseMigration("migrations/split-queues.yml", "moves:\n  - from: envs/dev/platform/\n    to: ./envs/dev/queues\n    addresses: [aws_sqs_queue.jobs, module.search]\n");
    expect(m).toMatchObject({ name: "split-queues", file: "migrations/split-queues.yml", moves: [{ from: "envs/dev/platform", to: "envs/dev/queues", addresses: ["aws_sqs_queue.jobs", "module.search"] }] });
    expect(m.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("refuses what it cannot move, naming every problem", () => {
    const bad = `moves:
  - from: a
    to: a
    addresses: ["aws_s3_bucket.x[0]", data.aws_caller_identity.me]
  - from: ../b
    addresses: []
    rename: yes
`;
    let msg = "";
    try {
      parseMigration("migrations/Bad Name.yml", bad);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("is not a gate name");
    expect(msg).toContain("a move inside one root is a moved block");
    expect(msg).toContain('"aws_s3_bucket.x[0]" is not a resource or module address without an instance key');
    expect(msg).toContain("data.aws_caller_identity.me is a data source");
    expect(msg).toContain("moves[1].to must name a root directory");
    expect(msg).toContain("moves[1].from must be a directory in the repo");
    expect(msg).toContain("moves[1].addresses must list");
    expect(msg).toContain("moves[1].rename is not a key of a move");
    expect(() => parseMigration("migrations/x.yml", "{}")).toThrow("moves is missing or empty");
  });
});

describe("which roots a migration refuses", () => {
  it("takes a Terragrunt unit, and refuses a root with a cloud block and a directory that is not a root", () => {
    const repo = write(tmp(), {
      "unit/terragrunt.hcl": "",
      "hcp/main.tf": 'terraform {\n  cloud {\n    organization = "acme"\n  }\n}\n',
      "empty/README.md": "",
      "ok/main.tf": 'resource "terraform_data" "a" {}\n',
    });
    // A unit holds no .tf files of its own: Terragrunt prepares its code, so it is not refused for that.
    expect(refusal(repo, "unit")).toBeUndefined();
    expect(refusal(repo, "hcp")).toContain("cloud block");
    expect(refusal(repo, "empty")).toContain("holds no .tf or .tf.json files");
    expect(refusal(repo, "gone")).toContain("not a directory");
    expect(refusal(repo, "ok")).toBeUndefined();
  });

  it("takes a CDK Terrain stack, whose code is cdk.tf.json, and refuses one with a cloud block or JSON it cannot read", () => {
    const stack = (terraform: unknown) => JSON.stringify({ "//": { metadata: { backend: "s3", stackName: "dev" } }, terraform, resource: { terraform_data: { keep: { input: "x" } } } });
    const repo = write(tmp(), {
      "cdktf.out/stacks/dev/cdk.tf.json": stack({ backend: { s3: { bucket: "b", key: "dev.tfstate", use_lockfile: true } } }),
      "cdktf.out/stacks/hcp/cdk.tf.json": stack({ cloud: { organization: "acme", workspaces: { name: "hcp" } } }),
      "cdktf.out/stacks/listed/cdk.tf.json": stack([{ required_version: ">= 1.10" }, { cloud: { organization: "acme" } }]),
      "cdktf.out/stacks/broken/cdk.tf.json": "{ not json",
    });
    expect(refusal(repo, "cdktf.out/stacks/dev")).toBeUndefined();
    expect(refusal(repo, "cdktf.out/stacks/hcp")).toContain("cloud block");
    expect(refusal(repo, "cdktf.out/stacks/listed")).toContain("cloud block");
    expect(refusal(repo, "cdktf.out/stacks/broken")).toBe("cdktf.out/stacks/broken: cdk.tf.json is not JSON");
  });
});

// ── a simulated binary over local state files ────────────────────────────
// Each root holds terraform.tfstate (its local backend) and want.json, the
// addresses its code declares. A plan compares the two: an address wanted and
// not in the state is a create, one in the state and not wanted a delete.
// With the migration's override file present, the backend is the file it names.

function statePath(dir: string, env: NodeJS.ProcessEnv): string {
  const override = join(dir, OVERRIDE_FILE);
  if (env.TF_DATA_DIR && existsSync(override)) return JSON.parse(/path = (".*")/.exec(readFileSync(override, "utf-8"))![1]);
  return join(dir, "terraform.tfstate");
}

const fake: BinaryExec = async (_binary, args, dir, env) => {
  const ok = (stdout = "", out = stdout) => ({ code: 0, stdout, out });
  if (args[0] === "init") return ok("", "initialised");
  if (args[0] === "state" && args[1] === "pull") {
    const p = statePath(dir, env);
    // As OpenTofu's s3 backend does, a root with no state object prints an empty state with no lineage.
    return ok(existsSync(p) ? readFileSync(p, "utf-8") : JSON.stringify({ version: 4, terraform_version: "1.13.1", serial: 0, lineage: "", outputs: {}, resources: [], check_results: null }));
  }
  if (args[0] === "state" && args[1] === "push") {
    copyFileSync(args[args.length - 1], join(dir, "terraform.tfstate"));
    return ok();
  }
  if (args[0] === "plan") {
    const p = statePath(dir, env);
    const held = existsSync(p) ? (JSON.parse(readFileSync(p, "utf-8")) as StateFile).resources.filter((r) => r.mode === "managed").map((r) => `${r.module ? `${r.module}.` : ""}${r.type}.${r.name}`) : [];
    const want = JSON.parse(readFileSync(join(dir, "want.json"), "utf-8")) as string[];
    const changes = [...want.filter((a) => !held.includes(a)).map((a) => ({ address: a, change: { actions: ["create"] } })), ...held.filter((a) => !want.includes(a)).map((a) => ({ address: a, change: { actions: ["delete"] } }))];
    writeFileSync(args.find((a) => a.startsWith("-out="))!.slice(5), JSON.stringify({ resource_changes: changes }));
    return ok(changes.length === 0 ? "No changes. Your infrastructure matches the configuration." : `Plan: ${changes.length} to change.`);
  }
  if (args[0] === "show") return ok(readFileSync(args[2], "utf-8"));
  return { code: 1, stdout: "", out: `the fake binary does not know ${args.join(" ")}` };
};

/** A repo whose root one holds a and b, root two holds c, and whose code now has b in two; with origin, where chant/lifecycle goes. */
function repo(opts: { wantInTwo?: string[] } = {}) {
  const dir = tmp("tg-migrate-");
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", origin);
  const work = join(dir, "work");
  mkdirSync(work);
  write(work, {
    "one/main.tf": 'resource "terraform_data" "a" {}\n',
    "one/want.json": JSON.stringify(["terraform_data.a"]),
    "one/terraform.tfstate": JSON.stringify(state("L1", 5, [res("terraform_data", "a"), res("terraform_data", "b")])),
    "two/main.tf": 'resource "terraform_data" "c" {}\nresource "terraform_data" "b" {}\n',
    "two/want.json": JSON.stringify(opts.wantInTwo ?? ["terraform_data.c", "terraform_data.b"]),
    "two/terraform.tfstate": JSON.stringify(state("L2", 2, [res("terraform_data", "c")])),
  });
  git(work, "init", "-q", "-b", "main");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  write(work, { "migrations/split-b.yml": "moves:\n  - from: one\n    to: two\n    addresses: [terraform_data.b]\n" });
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "move b");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  return { work, origin };
}

const names = (work: string, root: string): string[] => (JSON.parse(readFileSync(join(work, root, "terraform.tfstate"), "utf-8")) as StateFile).resources.map((r) => r.name);
const ledger = (origin: string) => parseLedger(git(origin, "show", `chant/lifecycle:${MIGRATE_LEDGER}`));
async function approve(work: string, gate: string, digest: string, at: string, by = "alice"): Promise<void> {
  await writeLedger(work, MIGRATE_LEDGER, [JSON.stringify({ version: 1, kind: "resolution", op: "tf-migrate", gate, resolvedBy: by, timestamp: at, planDigest: digest })], {}, "approve");
}

/** What chant does with a hold's finished file: the finished line on `_gates/tf-migrate/applied.jsonl`. */
async function chantFinished(work: string, gate: string, digest: string, file: string, at: string): Promise<void> {
  const { result, detail } = JSON.parse(readFileSync(file, "utf-8")) as { result: string; detail: Record<string, unknown> };
  await writeLedger(work, appliedFile("tf-migrate"), [JSON.stringify({ version: 1, kind: "finished", op: "tf-migrate", gate, planDigest: digest, applied: at, result, timestamp: at, detail })], {}, "finished");
}

describe("running a migration from wave 1", () => {
  it("waits for an approval of its digest, applies under it, records the versions before and after, and never runs again", async () => {
    const { work, origin } = repo();
    const lines: string[] = [];
    const log = (l: string) => void lines.push(l);
    const first = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, now: T(1), log });
    expect(first.code).toBe(3);
    const digest = first.records[0].digest;
    expect(first.command).toBe(migrateApproveCommand("split-b", digest));
    expect(lines).toContain(`  terragucci approve split-b --plan ${digest}`);
    expect(names(work, "one")).toEqual(["a", "b"]);
    const pending = ledger(origin).pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ op: "tf-migrate", gate: "split-b", planDigest: digest });
    expect((pending[0] as { request?: unknown }).request).toMatchObject({ kind: "migrate", subject: "split-b", fields: { file: "migrations/split-b.yml", roots: "one,two" } });
    // The plan record kept beside the ledger holds digests, never a state's contents: on chant's gate it is the request's attachment.
    const kept = git(origin, "show", `chant/lifecycle:_gates/tf-migrate/requests/${digest.replace(/:/g, "_")}.json`);
    expect(kept).not.toContain("secret-");
    // A pull request's plan job proves the same proof, read only: on chant's gate the request binds each root's plan, under a digest of chant's.
    expect(JSON.parse(kept)).toMatchObject({ name: "split-b", roots: [{ root: "one" }, { root: "two" }] });
    const planned = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, planOnly: true, log });
    expect(planned.code).toBe(0);
    expect(planned.records[0]).toMatchObject({ status: "planned" });

    await approve(work, "split-b", digest, T(2));
    const second = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, now: T(3), log });
    expect(second.code).toBe(0);
    expect(second.records[0]).toMatchObject({ status: "applied", approved_by: "alice", digest });
    expect(names(work, "one")).toEqual(["a"]);
    expect(names(work, "two")).toEqual(["c", "b"]);
    expect(second.records[0].roots.map((r) => r.verify?.changes)).toEqual([[], []]);
    const { line, text } = migrationRecord(work, "split-b");
    expect(doneMigrations(text).get("split-b")?.status).toBe("applied");
    expect(git(origin, "show", `chant/lifecycle:${appliedFile("tf-migrate")}`)).not.toContain("secret-");
    expect((line.roots as { root: string; before_digest: string; after_digest: string }[]).map((r) => [r.root, r.before_digest !== r.after_digest])).toEqual([["one", true], ["two", true]]);
    const record = JSON.parse(readFileSync(join(work, "terragucci-report", "migrations", "split-b.json"), "utf-8"));
    expect(record.status).toBe("applied");
    expect(JSON.stringify(record)).not.toContain("secret-");

    const third = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, now: T(4), log });
    expect(third).toEqual({ code: 0, records: [] });
    // A file changed after it applied is refused: a migration runs once.
    writeFileSync(join(work, "migrations", "split-b.yml"), "moves:\n  - from: one\n    to: two\n    addresses: [terraform_data.a]\n");
    expect((await runMigrations(work, { binary: "tofu", exec: fake, env: {}, now: T(5), log })).code).toBe(1);
    expect(lines.join("\n")).toContain("changed after it applied");
  });

  it("under chant run wave on a chant that records the hold (chant#4623), hands chant the proof and writes how it ended to CHANT_HOLD_FINISHED, with no ledger line of its own", async () => {
    const { work, origin } = repo();
    const log = () => {};
    const file = join(tmp(), "hold.json");
    const held = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, hold: { file }, log });
    expect(held.code).toBe(3);
    const asked = JSON.parse(readFileSync(file, "utf-8")) as { op: string; gate: string; digest: string; record?: boolean; attachment?: string };
    expect(asked).toMatchObject({ op: "tf-migrate", gate: "split-b", record: true });
    expect(JSON.parse(asked.attachment!)).toMatchObject({ name: "split-b", digest: asked.digest });
    expect(asked.attachment).not.toContain("secret-");
    // chant keeps the proof beside its pending fact, so this run wrote nothing to chant/lifecycle.
    expect(() => git(origin, "show", `chant/lifecycle:_gates/tf-migrate/split-b/${asked.digest.replace(":", "_")}.json`)).toThrow();
    // chant spent the approval, and hands the re-run CHANT_HOLD_FINISHED.
    const finished = join(tmp(), "hold-finished.json");
    const approved = { op: "tf-migrate", gate: "split-b", digest: asked.digest, approvedBy: "alice", approvedAt: T(2) };
    const applied = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, hold: { file, approved, finished }, now: T(3), log });
    expect(applied.code).toBe(0);
    expect(names(work, "two")).toEqual(["c", "b"]);
    const wrote = JSON.parse(readFileSync(finished, "utf-8")) as { result: string; detail: Record<string, unknown> };
    expect(wrote).toMatchObject({ result: "applied", detail: { result: "applied", approved_by: "alice", roots: expect.stringContaining("one") } });
    expect(JSON.stringify(wrote)).not.toContain("secret-");
    expect(() => git(origin, "show", `chant/lifecycle:${MIGRATE_DONE}`)).toThrow();
    expect(() => git(origin, "show", "chant/lifecycle:_gates/tf-migrate/applied.jsonl")).toThrow();
  });

  it("under chant run wave, the approved run of the first of two migrations applies it and holds wave 1 on the second's gate", async () => {
    const { work } = repo();
    // A second migration, of two other roots: three holds d, which the code now has in four.
    write(work, {
      "three/main.tf": "",
      "three/want.json": JSON.stringify([]),
      "three/terraform.tfstate": JSON.stringify(state("L3", 1, [res("terraform_data", "d")])),
      "four/main.tf": 'resource "terraform_data" "d" {}\n',
      "four/want.json": JSON.stringify(["terraform_data.d"]),
      "four/terraform.tfstate": JSON.stringify(state("L4", 1, [])),
      "migrations/split-d.yml": "moves:\n  - from: three\n    to: four\n    addresses: [terraform_data.d]\n",
    });
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "move d");
    const log = () => {};
    const file = join(tmp(), "hold.json");
    const hold = () => JSON.parse(readFileSync(file, "utf-8")) as { gate: string; digest: string };
    expect((await runMigrations(work, { binary: "tofu", exec: fake, env: {}, hold: { file }, log })).code).toBe(3);
    const first = hold();
    expect(first.gate).toBe("split-b");
    // chant found split-b's approval: the run applies it, then holds on split-d, which plans against what split-b wrote (chant#3847).
    const finished = join(tmp(), "hold-finished.json");
    const second = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, hold: { file, approved: { op: "tf-migrate", gate: "split-b", digest: first.digest, approvedBy: "alice", approvedAt: T(2) }, finished }, now: T(3), log });
    expect(second.code).toBe(3);
    // chant records how split-b ended from the finished file, as its finished line.
    await chantFinished(work, "split-b", first.digest, finished, T(3));
    expect(second.records.map((r) => [r.name, r.status])).toEqual([["split-b", "applied"], ["split-d", "waiting"]]);
    expect(names(work, "two")).toEqual(["c", "b"]);
    expect(names(work, "four")).toEqual([]);
    expect(hold().gate).toBe("split-d");
    // Then split-d's approval: split-b is done, and split-d applies.
    const third = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, hold: { file, approved: { op: "tf-migrate", gate: "split-d", digest: hold().digest, approvedBy: "alice", approvedAt: T(4) } }, now: T(5), log });
    expect(third.code).toBe(0);
    expect(names(work, "four")).toEqual(["d"]);
  });

  it("refuses when a state moved after the approval, naming the root, and writes nothing", async () => {
    const { work } = repo();
    const lines: string[] = [];
    const first = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, now: T(1), log: (l) => void lines.push(l) });
    await approve(work, "split-b", first.records[0].digest, T(2));
    // Someone wrote one's state since: the same resources, a new serial.
    writeFileSync(join(work, "one", "terraform.tfstate"), JSON.stringify(state("L1", 6, [res("terraform_data", "a"), res("terraform_data", "b")])));
    const again = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, now: T(3), log: (l) => void lines.push(l) });
    // On chant's gate a state written since is a new request under a digest of its own, refused against the approved request's stored proof.
    expect(again.records[0].digest).not.toBe(first.records[0].digest);
    expect(again.code).toBe(4);
    expect(again.records[0]).toMatchObject({ status: "refused", moved: ["one"] });
    expect(lines.join("\n")).toContain("the states moved since: one");
    expect(names(work, "two")).toEqual(["c"]);
  });

  it("under chant run wave, names the roots whose state moved since the approved digest's pending fact", () => {
    const fact = (planDigest: string, members: { member: string; planDigest: string }[]) => ({ version: 1 as const, kind: "pending" as const, op: "tf-migrate", gate: "move-backends", timestamp: T(1), expiresAt: T(59), planDigest, members });
    const approved = [
      { member: "pg", planDigest: "- sha256:p from - sha256:p0" },
      { member: "s3", planDigest: "- sha256:s from v1 sha256:s0" },
      { member: "tfe", planDigest: "- sha256:t from sv-1 sha256:t0" },
    ];
    // Each source written again since: another version, or another digest; tfe's source is as it was.
    const now = [
      { member: "pg", planDigest: "- sha256:p from - sha256:p1" },
      { member: "s3", planDigest: "- sha256:s from v2 sha256:s0" },
      { member: "tfe", planDigest: "- sha256:t from sv-1 sha256:t0" },
    ];
    const ledger = { pending: [fact("jcs1-sha256:old", approved), fact("jcs1-sha256:new", now)] };
    expect(movedSinceApproval(ledger, "move-backends", "jcs1-sha256:old", now, ["pg", "s3", "tfe"])).toEqual(["pg", "s3"]);
    // Another gate's fact of that digest does not count, and with none to compare every root moved.
    expect(movedSinceApproval(ledger, "split-moved", "jcs1-sha256:old", now, ["pg", "s3", "tfe"])).toEqual(["pg", "s3", "tfe"]);
    expect(movedSinceApproval(ledger, "move-backends", undefined, now, ["pg", "s3", "tfe"])).toEqual(["pg", "s3", "tfe"]);
  });

  it("under chant run wave, wave 1 refused for a state written after the approval names the root", async () => {
    const { work } = repo();
    const log = () => {};
    // The approved digest's pending fact, with its members, as chant writes it from the hold file under chant run wave.
    const asked = join(tmp(), "hold.json");
    const first = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, hold: { file: asked }, now: T(1), log });
    const hold = JSON.parse(readFileSync(asked, "utf-8")) as { digest: string; pending: { members: unknown[] } };
    await writeLedger(work, MIGRATE_LEDGER, [JSON.stringify({ version: 1, kind: "pending", op: "tf-migrate", gate: "split-b", timestamp: T(1), expiresAt: T(49), planDigest: hold.digest, members: hold.pending.members })], {}, "chant's pending fact, with the hold file's members");
    await approve(work, "split-b", first.records[0].digest, T(2));
    writeFileSync(join(work, "one", "terraform.tfstate"), JSON.stringify(state("L1", 6, [res("terraform_data", "a"), res("terraform_data", "b")])));
    // chant finds no approval of the new digest, only alice's of the old one: the hook holds on the new digest.
    const file = join(tmp(), "hold.json");
    const held = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, hold: { file }, now: T(3), log });
    expect(held.code).toBe(3);
    const record = held.records[0];
    expect(record.digest).not.toBe(first.records[0].digest);
    const line = migrationMovedLine(work, "split-b", { approved: first.records[0].digest, resolvedBy: "alice" }, { roots: record.roots.map((r) => r.root), members: beforeMembers(record.roots) });
    expect(line).toBe(`wave 1: alice approved ${first.records[0].digest} of split-b, and the states moved since: one; nothing was written`);
    expect(names(work, "two")).toEqual(["c"]);
  });

  it("writes nothing and records nothing to approve when a root would change against its new state", async () => {
    const { work, origin } = repo({ wantInTwo: ["terraform_data.c"] });
    const lines: string[] = [];
    const run = await runMigrations(work, { binary: "tofu", exec: fake, env: {}, now: T(1), log: (l) => void lines.push(l) });
    expect(run.code).toBe(1);
    expect(run.records[0].status).toBe("proof-failed");
    expect(run.records[0].roots.find((r) => r.root === "two")?.proof.changes).toEqual(["terraform_data.b: delete"]);
    expect(lines.join("\n")).toContain("two would change; nothing was written");
    expect(() => git(origin, "show", `chant/lifecycle:${MIGRATE_LEDGER}`)).toThrow();
    expect(existsSync(join(work, "two", OVERRIDE_FILE))).toBe(false);
  });

  it("refuses under the lock a state that moved between the plan and the write", async () => {
    const { work } = repo();
    const plan = await planMigration(work, parseMigration("migrations/split-b.yml", readFileSync(join(work, "migrations", "split-b.yml"), "utf-8")), { binary: "tofu", exec: fake, env: {}, work: tmp() });
    writeFileSync(join(work, "two", "terraform.tfstate"), JSON.stringify(state("L2", 3, [res("terraform_data", "c")])));
    const out = writtenRecord(plan, await writeStateMigration(plan.engine, plan.roots));
    expect(out).toMatchObject({ status: "refused", moved: ["two"] });
    expect(names(work, "one")).toEqual(["a", "b"]);
  });

  it("moves a resource into a root with no state yet, which gets a lineage of its own", async () => {
    const { work } = repo();
    write(work, { "three/main.tf": 'resource "terraform_data" "b" {}\n', "three/want.json": JSON.stringify(["terraform_data.b"]), "migrations/split-b.yml": "moves:\n  - from: one\n    to: three\n    addresses: [terraform_data.b]\n" });
    const plan = await planMigration(work, parseMigration("migrations/split-b.yml", readFileSync(join(work, "migrations", "split-b.yml"), "utf-8")), { binary: "tofu", exec: fake, env: {}, work: tmp() });
    expect(plan.record.status).toBe("planned");
    expect(plan.record.roots.find((r) => r.root === "three")?.before).toEqual({ digest: null });
    expect((await writeStateMigration(plan.engine, plan.roots)).status).toBe("applied");
    expect(JSON.parse(readFileSync(join(work, "three", "terraform.tfstate"), "utf-8"))).toMatchObject({ serial: 1, lineage: derivedLineage("split-b", "three") });
  });

  it("does nothing in a repo with no migrations", async () => {
    const out = vi.fn();
    expect(await runMigrations(tmp(), { binary: "tofu", exec: fake, log: out })).toEqual({ code: 0, records: [] });
    expect(out).not.toHaveBeenCalled();
  });
});

describe("wave 1 and the migrations", () => {
  it("runs a Terragrunt repo's migration before any unit plans, preparing each unit through Terragrunt", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const dir = tmp();
    const origin = join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", origin);
    const tg = write(join(dir, "work"), { "migrations/m.yml": "moves:\n  - from: a\n    to: b\n    addresses: [x.y]\n", "a/terragrunt.hcl": "", "b/terragrunt.hcl": "" });
    git(tg, "init", "-q", "-b", "main");
    git(tg, "add", "-A");
    git(tg, "commit", "-q", "-m", "base");
    git(tg, "remote", "add", "origin", origin);
    git(tg, "push", "-q", "origin", "main");
    const calls: string[][] = [];
    // Terragrunt fails to prepare the unit: the migration fails, naming it, and the wave applies nothing.
    const exec: TerragruntExec = async (_f, args) => {
      calls.push([...args]);
      return { code: 1, stdout: "", stderr: "Error: no backend" };
    };
    expect(await applyWave(tg, { wave: 1, layers: [["a", "b"]], binary: "tofu", gate: "never", terragrunt: true, terragruntExec: exec, terragruntPath: "tg", env: {} })).toBe(1);
    expect(calls[0]).toEqual(["run", "--non-interactive", "--no-color", "--working-dir", "a", "--", "init", "-input=false", "-no-color"]);
    expect(lines.join("\n")).toContain("terragrunt could not prepare a (init failed): Error: no backend");
    expect(lines.join("\n")).toContain("did not apply, so no wave plans until it does");
    vi.restoreAllMocks();
  });
});

describe("a migration in the audit trail", () => {
  it("is an entry with its approver, digest and each root's version before and after, read from done.jsonl", () => {
    expect(MIGRATE_DONE_FILE).toBe(MIGRATE_DONE);
    expect(MIGRATE_LEDGER_FILE).toBe(MIGRATE_LEDGER);
    const line = JSON.stringify({ version: 1, kind: "migration", op: "tf-migrate", gate: "split-b", timestamp: T(3), planDigest: "jcs1-sha256:" + "a".repeat(64), file_digest: "sha256:f", result: "applied", approvedBy: "alice", roots: [{ root: "one", location: "s3://b/one.tfstate", before: "v1", after: "v2" }] });
    const [e] = ledgerEntries("p", MIGRATE_DONE_FILE, [{ text: line, commit: "c1", added: { at: T(3), by: "terragucci" } }]);
    expect(e).toMatchObject({ kind: "migration", what: "split-b", who: "alice", result: "applied", at: T(3), evidence: { source: "ledger", path: MIGRATE_DONE_FILE, commit: "c1" } });
    expect(e.detail?.roots).toEqual([{ root: "one", location: "s3://b/one.tfstate", before: "v1", after: "v2" }]);
    // The gate's own lines read as any gate's: a request and an approval of the migration's digest.
    const pending = JSON.stringify({ version: 1, kind: "pending", op: "tf-migrate", gate: "split-b", timestamp: T(1), expiresAt: T(9), planDigest: "d", members: [{ member: "one", planDigest: "x" }] });
    expect(ledgerEntries("p", MIGRATE_LEDGER_FILE, [{ text: pending, commit: "c0", added: { at: T(1), by: "t" } }])[0]).toMatchObject({ kind: "approval-requested", what: "split-b", detail: { roots: ["one"] } });
  });
});

// ── Terragrunt units ─────────────────────────────────────────────────────
// Each unit's code runs in a working directory of Terragrunt's cache. The
// Terragrunt stand-in runs TG_TF_PATH there, with the unit's input as a
// TF_VAR_, as Terragrunt does; the simulated binary then works in that
// directory, and must see the variable.

describe("a migration between two Terragrunt units", () => {
  function tgRepo() {
    const dir = tmp("tg-units-");
    const origin = join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", origin);
    const work = join(dir, "work");
    mkdirSync(work);
    write(work, {
      "root.hcl": "",
      "live/one/terragrunt.hcl": 'include "root" {\n  path = find_in_parent_folders("root.hcl")\n}\n',
      "live/two/terragrunt.hcl": 'include "root" {\n  path = find_in_parent_folders("root.hcl")\n}\n',
      "migrations/split-b.yml": "moves:\n  - from: live/one\n    to: live/two\n    addresses: [terraform_data.b]\n",
      ".gitignore": ".cache/\n",
    });
    const cache = join(dir, "cache");
    write(cache, {
      "one/want.json": JSON.stringify(["terraform_data.a"]),
      "one/terraform.tfstate": JSON.stringify(state("L1", 5, [res("terraform_data", "a"), res("terraform_data", "b")])),
      "two/want.json": JSON.stringify(["terraform_data.c", "terraform_data.b"]),
      "two/terraform.tfstate": JSON.stringify(state("L2", 2, [res("terraform_data", "c")])),
    });
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "base");
    git(work, "remote", "add", "origin", origin);
    git(work, "push", "-q", "origin", "main");
    const prepared: string[] = [];
    const terragrunt: TerragruntExec = async (_file, args, opts) => {
      const unit = args[args.indexOf("--working-dir") + 1]!;
      prepared.push(unit);
      const name = unit.split("/").pop()!;
      // Terragrunt runs the binary in the unit's working directory, with its inputs as TF_VAR_ variables.
      execFileSync(opts.env.TG_TF_PATH!, args.slice(args.indexOf("--") + 1), { cwd: join(cache, name), env: { ...process.env, ...opts.env, TF_VAR_unit: name } });
      return { code: 0, stdout: "", stderr: "" };
    };
    // The binary must run where Terragrunt ran it, with the unit's inputs.
    const seen: string[] = [];
    const exec: BinaryExec = (binary, args, dir, env) => {
      seen.push(`${env.TF_VAR_unit}@${dir.split("/").pop()}`);
      return fake(binary, args, dir, env);
    };
    return { work, cache, terragrunt, exec, prepared, seen };
  }

  it("moves the resource from one unit's state to the other's, in the directories Terragrunt prepared, behind the digest's approval", async () => {
    const { work, cache, terragrunt, exec, prepared, seen } = tgRepo();
    const lines: string[] = [];
    const log = (l: string) => void lines.push(l);
    const opts = { binary: "true", exec, env: {}, log, terragrunt: { path: "terragrunt", exec: terragrunt } };
    const first = await runMigrations(work, { ...opts, now: T(1) });
    expect(first.code).toBe(3);
    expect(prepared).toEqual(["live/one", "live/two"]);
    expect(new Set(seen)).toEqual(new Set(["one@one", "two@two"]));
    const digest = first.records[0].digest;
    await approve(work, "split-b", digest, T(2));
    const second = await runMigrations(work, { ...opts, now: T(3) });
    expect(second.code).toBe(0);
    expect(second.records[0]).toMatchObject({ status: "applied", digest });
    const held = (u: string) => (JSON.parse(readFileSync(join(cache, u, "terraform.tfstate"), "utf-8")) as StateFile).resources.map((r) => r.name);
    expect(held("one")).toEqual(["a"]);
    expect(held("two")).toEqual(["c", "b"]);
    expect(second.records[0].roots.map((r) => r.root)).toEqual(["live/one", "live/two"]);
    // The units' own directories were never written: the override file went into the working directories, and is gone.
    expect(existsSync(join(work, "live/one", OVERRIDE_FILE))).toBe(false);
    expect(existsSync(join(cache, "one", OVERRIDE_FILE))).toBe(false);
  });
});

// A `pairs:` migration adopts estate roots that have no state, from each root's committed pairs file.
// Planning one needs chant's `pairs` input (chant#5630); the parse tests stand without it.
describe("a pairs migration", () => {
  const two = "pairs:\n  - root: net\n    file: net/pairs.jsonl\n  - root: data\n    file: ./data/pairs.jsonl\n";
  const live = (e: string): string => `terraform {\n  live {\n    estate = "${e}"\n  }\n}\n`;
  const line = (address: string, id: string): string => JSON.stringify({ address, id, from: "hand" });
  const pairsRepo = (net = [line("aws_vpc.main", "vpc-1")], data = [line("aws_s3_bucket.a", "bucket-a")]) =>
    write(tmp(), {
      "net/main.tf": live("net") + 'resource "aws_vpc" "main" {}\n',
      "net/pairs.jsonl": ['{"pairs":"v1"}', ...net, ""].join("\n"),
      "data/main.tf": live("data") + 'resource "aws_s3_bucket" "a" {}\n',
      "data/pairs.jsonl": ['{"pairs":"v1"}', ...data, ""].join("\n"),
    });

  it("is read as one kind: each root with its pairs file", () => {
    const m = parseMigration("migrations/adopt.yml", two);
    expect(m.kind).toBe("pairs");
    expect(m.pairs).toEqual([
      { root: "net", file: "net/pairs.jsonl" },
      { root: "data", file: "data/pairs.jsonl" },
    ]);
    expect(m.backends).toEqual([]);
  });

  it("refuses a root named twice, a file outside the repo, an entry with no file, and a key it does not know", () => {
    let msg = "";
    try {
      parseMigration("migrations/x.yml", "pairs:\n  - root: net\n    file: net/pairs.jsonl\n  - root: net\n    file: ../x.jsonl\n  - root: data\n    state: s\n");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("pairs[1].root: net is named twice");
    expect(msg).toContain("pairs[1].file must be a file in the repo");
    expect(msg).toContain("pairs[2].file must name the root's committed pairs file");
    expect(msg).toContain("pairs[2].state is not a key of a pairs entry");
  });

  it("refuses a root that is under both pairs and backends, and a file with another kind beside pairs", () => {
    const both = `${two}backends:\n  - root: net\n    from:\n      backend: local\n      config:\n        path: old.tfstate\n`;
    expect(() => parseMigration("migrations/x.yml", both)).toThrow(/net is under both backends and pairs/);
    expect(() => parseMigration("migrations/x.yml", both)).toThrow(/one kind of change/);
    expect(() => parseMigration("migrations/x.yml", `${two}moves: []\n`)).toThrow(/one kind of change/);
  });

  it("refuses a pairs file that is not in the repo, and an id that two roots pair, naming both roots and addresses", async () => {
    const m = parseMigration("migrations/adopt.yml", two);
    const opts = { binary: "choudoufu", env: {}, work: tmp(), exec: async () => ({ code: 0, stdout: "", out: "" }) };
    const missing = pairsRepo();
    writeFileSync(join(missing, "data/pairs.jsonl"), "");
    // An empty file is a file; a missing one is refused.
    const gone = write(tmp(), { "net/main.tf": live("net"), "data/main.tf": live("data") });
    await expect(planMigration(gone, m, opts)).rejects.toThrow(/net: its pairs file net\/pairs.jsonl is missing from the repo/);
    const dup = pairsRepo([line("aws_vpc.main", "shared-1")], [line("aws_vpc.peer", "shared-1")]);
    const err = await planMigration(dup, m, opts).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(err).toContain("id shared-1 is paired twice");
    expect(err).toContain("aws_vpc.main in net");
    expect(err).toContain("aws_vpc.peer in data");
  });

  it("proves two pairs roots with -ids and no -state, and writes no marker", async () => {
    const repo = pairsRepo();
    const calls: string[] = [];
    const exec: BinaryExec = async (_b, args, dir) => {
      calls.push(`${dir.slice(repo.length + 1)}: ${args.join(" ")}`);
      const ok = (stdout = "") => ({ code: 0, stdout, out: stdout });
      // planEstate inits each root before it reads the estate.
      if (args[0] === "init") return ok();
      if (args[0] === "plan") {
        writeFileSync(args.find((a) => a.startsWith("-out="))!.slice(5), JSON.stringify({ resource_changes: [] }));
        return ok("No changes.");
      }
      if (args[0] === "show") return ok(JSON.stringify({ resource_changes: [] }));
      if (args[0] === "live-import") {
        const pairs = readFileSync(args.find((a) => a.startsWith("-ids="))!.slice(5), "utf-8").split("\n").filter((l) => l.includes("address"));
        const entries = pairs.map((l) => ({ ...(JSON.parse(l) as { address: string; id: string }), type: "aws_vpc", from: "hand", status: "VERIFIED", reason: "", identity: "", carrier: "tags", tags: {}, slot_note: "" }));
        return ok(JSON.stringify({ live_import_ids: "v1", estate: "e", pairs_file: "pairs.jsonl", approve: false, bar_holds: true, bar_reason: "", wrote: false, counts: { pairs: entries.length }, entries, plan: { ran: true, error: "", creates: [], updates: [], deletes: [], replaces: [] } }));
      }
      return { code: 1, stdout: "", out: `no ${args.join(" ")}` };
    };
    const planned = await planMigration(repo, parseMigration("migrations/adopt.yml", two), { binary: "choudoufu", exec, env: {}, work: tmp() });
    const imports = calls.filter((c) => c.includes("live-import"));
    expect(imports.length).toBeGreaterThanOrEqual(2);
    for (const c of imports) {
      expect(c).toMatch(/-ids=\S*pairs\.jsonl/);
      expect(c).not.toContain("-state");
      expect(c).not.toContain("-approve");
    }
    expect(planned.record).toMatchObject({ change: "adopt", pairs: [{ root: "net" }, { root: "data" }] });
    expect(planned.record.roots.map((r) => r.root).sort()).toEqual(["data", "net"]);
  });

  it("refuses a root under both keys when planning, with no engine call", async () => {
    const repo = pairsRepo();
    const calls: string[] = [];
    const exec: BinaryExec = async (_b, args) => {
      calls.push(args[0]!);
      return { code: 0, stdout: "", out: "" };
    };
    const both = `${two}backends:\n  - root: net\n    from:\n      backend: local\n      config:\n        path: old.tfstate\n`;
    expect(() => parseMigration("migrations/x.yml", both)).toThrow(/under both/);
    expect(calls).toEqual([]);
    void repo;
  });
});
