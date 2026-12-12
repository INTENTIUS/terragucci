import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseIdsReport } from "@intentius/chant-lexicon-terraform/estate-migration";
import { defaultIndexStore, duplicateIdProblems, estateRoots, pairingLines, migratePair, pairsFileOf, pairsNoteLines, pairsProblems, readPairingReport, proveLines } from "../src/migrate-pairs";
import { parseMigration, type BinaryExec } from "../src/migrate";
import { tmp, write } from "./helpers";

// A stubbed choudoufu: `live-import -pair-out` writes the pairs file the root's `pairs.json` names and prints the root's report,
// and `live-import -ids` (no -approve) prints the dry run's document. The listing is never read.
const live = (e: string): string => `terraform {\n  live {\n    estate = "${e}"\n  }\n}\n`;
const line = (address: string, id: string, from = "index:n1"): string => JSON.stringify({ address, id, from });

const report = (paired: [string, string][]) => ({
  pairing: "v1",
  paired: paired.map(([address, id]) => ({ address, type: address.split(".")[0], id })),
  ambiguous: [{ address: "aws_vpc.other", type: "aws_vpc", reason: "two listed objects match", candidates: [{ id: "vpc-a", native_id: "vpc-a", name: "a", line: line("aws_vpc.other", "vpc-a", "hand") }] }],
  unmatched: [{ address: "aws_kms_key.k", type: "aws_kms_key", reason: "no rule tells one listed key from another", candidates: [] }],
  unclaimed: [{ node: "n9", listed_type: "AWS::SQS::Queue", native_id: "q", id: "q", name: "orders", reason: "no declared instance matches" }],
  not_listed: [{ type: "aws_cloudwatch_log_group", addresses: ["aws_cloudwatch_log_group.app"], reason: "the index version did not list this type" }],
  kept: [],
  counts: { declared: 5, paired: paired.length },
});

function stub(repo: string, pairs: Record<string, [string, string][]>, calls: string[] = []): BinaryExec {
  return async (_binary, args, dir) => {
    calls.push(`${dir.slice(repo.length + 1)}: ${args.join(" ")}`);
    const root = dir.slice(repo.length + 1);
    const ok = (stdout = "") => ({ code: 0, stdout, out: stdout });
    if (args[0] === "init") return ok();
    if (args[0] === "live-import") {
      const out = args.find((a) => a.startsWith("-pair-out="));
      if (out) {
        const p = pairs[root] ?? [];
        writeFileSync(out.slice(10), ['{"pairs":"v1"}', ...p.map(([a, i]) => line(a, i)), ""].join("\n"));
        return ok(JSON.stringify(report(p)));
      }
      const ids = args.find((a) => a.startsWith("-ids="))!.slice(5);
      const lines = readFileSync(ids, "utf-8").split("\n").filter((l) => l.includes("address")).map((l) => JSON.parse(l) as { address: string; id: string });
      return ok(
        JSON.stringify({
          live_import_ids: "v1",
          estate: root,
          approve: false,
          bar_holds: true,
          bar_reason: "",
          wrote: false,
          entries: [...lines.map((l) => ({ ...l, type: "aws_x", from: "hand", status: "VERIFIED", reason: "", tags: { "tofu-estate": root, "tofu-address": l.address } })), ...(root === "data" ? [{ address: "aws_s3_bucket.gone", type: "aws_s3_bucket", id: "b", status: "MISSING", reason: "no live object has this id", tags: {} }] : [])],
          plan: { ran: true, error: "", create: 0, update: 1, delete: 0, replace: 0, creates: [], updates: ["aws_x.y"], deletes: [], replaces: [] },
        }),
      );
    }
    return { code: 1, stdout: "", out: `no ${args.join(" ")}` };
  };
}

// A listing store root: the directory that holds behold's index/.
const listing = () => write(tmp(), { "index/aws/123456789012/v.json": "{}" });

const estateRepo = () => write(tmp(), { "net/main.tf": live("net") + 'resource "aws_vpc" "main" {}\n', "data/main.tf": live("data") + 'resource "aws_s3_bucket" "a" {}\n', "plain/main.tf": 'resource "aws_s3_bucket" "p" {}\n' });

describe("terragucci migrate pair", () => {
  it("pairs two estate roots: two pairs files, one migration file, and the five groups per root", async () => {
    const repo = estateRepo();
    const store = listing();
    const out: string[] = [];
    const calls: string[] = [];
    const done = await migratePair(repo, "adopt", { binary: "choudoufu", env: {}, exec: stub(repo, { net: [["aws_vpc.main", "vpc-1"]], data: [["aws_s3_bucket.a", "bucket-a"]] }, calls), indexStore: store, log: (l) => out.push(l) });
    expect(done.code).toBe(0);
    expect(existsSync(join(repo, "net/pairs.jsonl"))).toBe(true);
    expect(existsSync(join(repo, "data/pairs.jsonl"))).toBe(true);
    expect(existsSync(join(repo, "plain/pairs.jsonl"))).toBe(false);
    expect(readFileSync(join(repo, "migrations/adopt.yml"), "utf-8")).toContain("pairs:\n  - root: data\n    file: data/pairs.jsonl\n  - root: net\n    file: net/pairs.jsonl\n");
    const m = parseMigration("migrations/adopt.yml", readFileSync(join(repo, "migrations/adopt.yml"), "utf-8"));
    expect(m.kind).toBe("pairs");
    const text = out.join("\n");
    for (const group of ["paired (1)", "more than one candidate (1)", "no counterpart (1)", "listed and claimed by no block (1)", "declared types the listing did not cover (1)"]) expect(text).toContain(group);
    expect(text).toContain("two listed objects match");
    expect(text).toContain("no rule tells one listed key from another");
    expect(text).toContain("the index version did not list this type");
    expect(calls.filter((c) => c.includes("-pair-out=")).every((c) => c.includes(`-index-store=${store}`) && c.endsWith("-json"))).toBe(true);
    expect(calls.some((c) => c.includes("-ids="))).toBe(false);
  });

  it("refuses an id that two roots pair, naming both roots and addresses, and writes no migration file", async () => {
    const repo = estateRepo();
    const out: string[] = [];
    const done = await migratePair(repo, "adopt", { binary: "choudoufu", env: {}, exec: stub(repo, { net: [["aws_vpc.main", "same-id"]], data: [["aws_vpc.peer", "same-id"]] }), indexStore: listing(), log: (l) => out.push(l) });
    expect(done.code).toBe(1);
    expect(existsSync(join(repo, "migrations/adopt.yml"))).toBe(false);
    const text = out.join("\n");
    expect(text).toContain("id same-id is paired twice");
    expect(text).toContain("aws_vpc.peer in data");
    expect(text).toContain("aws_vpc.main in net");
  });

  it("--prove runs live-import -ids without -approve per root and prints the tags, each missing pair with its reason, and the plan", async () => {
    const repo = estateRepo();
    const out: string[] = [];
    const calls: string[] = [];
    const done = await migratePair(repo, "adopt", { binary: "choudoufu", env: {}, exec: stub(repo, { net: [["aws_vpc.main", "vpc-1"]], data: [["aws_s3_bucket.a", "bucket-a"]] }, calls), indexStore: listing(), prove: true, log: (l) => out.push(l) });
    const ids = calls.filter((c) => c.includes("-ids="));
    expect(ids).toHaveLength(2);
    for (const c of ids) {
      expect(c).toContain("-estate=");
      expect(c).not.toContain("-approve");
    }
    const text = out.join("\n");
    expect(text).toContain("would tag aws_vpc.main (vpc-1): tofu-estate=net, tofu-address=aws_vpc.main");
    expect(text).toContain("missing aws_s3_bucket.gone (b): no live object has this id");
    expect(text).toContain("the bar holds");
    // data has a missing pair.
    expect(done.code).toBe(1);
  });

  it("refuses a migration file it did not write, a name that is not a migration name (saying what one is), a binary that is not choudoufu, and a store with no listing", async () => {
    const repo = write(estateRepo(), { "migrations/adopt.yml": "moves: []\n" });
    const o = { binary: "choudoufu", env: {}, exec: stub(repo, {}), indexStore: listing(), log: () => {} };
    await expect(migratePair(repo, "adopt", o)).rejects.toThrow(/migrate pair replaces only a file it wrote/);
    await expect(migratePair(repo, "Bad Name", o)).rejects.toThrow(/not a migration name.*lower-case letters, digits, dots, dashes and underscores\. Start with a letter or digit, as in cold-start/);
    await expect(migratePair(repo, "Cold-Start", o)).rejects.toThrow(/not a migration name/);
    await expect(migratePair(repo, "x", { ...o, binary: "tofu" })).rejects.toThrow(/choudoufu/);
    await expect(migratePair(repo, "x", { ...o, indexStore: join(repo, "nowhere") })).rejects.toThrow(/no account listing.*behold index aws/);
    // The store root is the directory that holds index/; index/ itself has no index/ beneath it.
    await expect(migratePair(repo, "x", { ...o, indexStore: join(listing(), "index") })).rejects.toThrow(/no account listing/);
  });

  it("writes an instanced directory's files as <dir>/<instance>.pairs.jsonl", () => {
    const repo = write(tmp(), { "terragucci.yml": "instances:\n  stack: [dev, prod]\n", "stack/main.tf": live("stack") });
    expect(pairsFileOf(repo, "stack@dev")).toBe("stack/dev.pairs.jsonl");
    expect(pairsFileOf(repo, "stack")).toBe("stack/pairs.jsonl");
    expect(estateRoots(repo)).toEqual(["stack@dev", "stack@prod"]);
  });
});

describe("the listing's store root", () => {
  it("is the directory that holds index/: the parent of BEHOLD_INDEX_DIR, else $XDG_DATA_HOME/behold, else ~/.local/share/behold", () => {
    expect(defaultIndexStore({ BEHOLD_INDEX_DIR: "/data/behold/index" }, "/home/dev")).toBe("/data/behold");
    expect(defaultIndexStore({ XDG_DATA_HOME: "/xdg" }, "/home/dev")).toBe("/xdg/behold");
    expect(defaultIndexStore({}, "/home/dev")).toBe("/home/dev/.local/share/behold");
  });
});

describe("pairs readers", () => {
  it("reads the engine's pairing report: the five groups, those already owned, those not expanded with the reason, and a candidate with no import id", () => {
    const r = readPairingReport(JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/pairs/pairing-report.json"), "utf-8")));
    expect([r.paired.length, r.ambiguous.length, r.unmatched.length, r.unclaimed.length, r.not_listed.length, r.owned.length, r.undetermined.length, r.kept]).toEqual([5, 3, 4, 7, 2, 1, 1, 2]);
    expect(r.declared).toBe(17);
    const text = pairingLines(".", "acme", "pairs.jsonl", r).join("\n");
    expect(text).toContain("already owned by this estate (1)");
    expect(text).toContain("aws_s3_bucket.mine  acme-mine");
    expect(text).toContain("could not be expanded (1)");
    expect(text).toContain("aws_s3_bucket.derived: count reads aws_s3_bucket.assets.bucket, which is not known from configuration");
    expect(text).toContain("no import id: There is no translation from AWS::IAM::RolePolicy");
    expect(text).toContain("note: Blocks under undetermined");
  });

  it("prints no owned or not-expanded section when the report has none", () => {
    const text = pairingLines(".", undefined, "pairs.jsonl", readPairingReport({ paired: [] })).join("\n");
    expect(text).not.toContain("already owned");
    expect(text).not.toContain("could not be expanded");
  });

  it("reads a report with a group missing and a field it does not know", () => {
    const r = readPairingReport({ paired: [{ address: "a.b", id: "1", extra: true }], future: [] });
    expect(r.paired).toEqual([{ address: "a.b", id: "1", candidates: [] }]);
    expect(r.ambiguous).toEqual([]);
  });

  it("finds an id of one type paired in two roots, and none in one root's repeats of its own or under another type", () => {
    const a = { root: "a", file: "a/p", pairs: [{ address: "x.one", id: "1" }] };
    const b = { root: "b", file: "b/p", pairs: [{ address: "x.two", id: "1" }] };
    expect(duplicateIdProblems([a, b])).toEqual(["id 1 is paired twice: x.one in a (a/p) and x.two in b (b/p). One object has one owner."]);
    expect(duplicateIdProblems([a])).toEqual([]);
    // The engine keys an id by its resource type: the same id under another type is another object.
    expect(duplicateIdProblems([a, { root: "b", file: "b/p", pairs: [{ address: "y.two", id: "1" }] }])).toEqual([]);
    const dir = write(tmp(), { "a/p": '{"pairs":"v1"}\n{"address":"x.one","id":"1"}\n', "b/p": '{"pairs":"v1"}\n{"address":"x.two","id":"1"}\n' });
    expect(pairsProblems(dir, [{ root: "a", file: "a/p" }, { root: "b", file: "b/p" }, { root: "c", file: "c/p" }])).toHaveLength(2);
  });

  it("reads the engine's dry-run document with chant's parser: the bar, its reason, each status, and the plan's addresses", () => {
    const run = parseIdsReport(readFileSync(join(import.meta.dirname, "fixtures/pairs/dry-run.json"), "utf-8"));
    expect(run.bar_holds).toBe(false);
    expect(run.bar_reason).toContain("2 to create");
    expect(run.entries.map((e) => e.status)).toEqual(["VERIFIED", "VERIFIED", "VERIFIED", "VERIFIED", "MISSING", "UNTAGGABLE", "REFUSED"]);
    expect(run.plan.creates).toEqual(['aws_s3_bucket.site["eu"]', "random_id.suffix"]);
    expect(run.plan.updates).toEqual(["aws_s3_bucket.logs"]);
    const text = proveLines("r", "acme", run).join("\n");
    expect(text).toContain("would tag aws_vpc.main (vpc-0abc): tofu-address=aws_vpc.main, tofu-estate=acme");
    expect(text).toContain("missing aws_s3_bucket.site");
    expect(text).toContain("refused aws_s3_bucket.ghost");
    expect(text).toContain("the bar does not hold");
  });

  it("reads the write's report: the outcomes the finished line counts", () => {
    const wrote = parseIdsReport(readFileSync(join(import.meta.dirname, "fixtures/pairs/approve.json"), "utf-8"));
    expect(wrote.approve).toBe(true);
    expect(wrote.entries.some((e) => e.outcome !== undefined)).toBe(true);
  });

  it("keys a duplicate id by type and id: one id under two types is not a repeat", () => {
    const a = { root: "a", file: "a/p", pairs: [{ address: "aws_vpc.one", id: "1" }] };
    expect(duplicateIdProblems([a, { root: "b", file: "b/p", pairs: [{ address: "aws_subnet.two", id: "1" }] }])).toEqual([]);
    expect(duplicateIdProblems([a, { root: "b", file: "b/p", pairs: [{ address: "module.m.aws_vpc.pool[0]", id: "1" }] }])).toHaveLength(1);
  });

  it("states each refused or missing pair of a dry run with its reason", () => {
    const run = parseIdsReport(JSON.stringify({ live_import_ids: "v1", entries: [{ address: "a.b", status: "REFUSED", reason: "not found" }], plan: { ran: true, creates: ["a.c"] } }));
    expect(run.bar_holds).toBe(false);
    expect(proveLines("r", "e", run).join("\n")).toContain("refused a.b: not found");
  });
});

describe("the plan note of a pairs migration", () => {
  it("shows per root the verified count, the pairs file, each change with its reason, the in-place updates and the digest", () => {
    const record = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/pairs/record.json"), "utf-8")) as Parameters<typeof pairsNoteLines>[0];
    const expected = readFileSync(join(import.meta.dirname, "fixtures/pairs/plan-note.txt"), "utf-8").trimEnd();
    expect(pairsNoteLines(record).join("\n")).toBe(expected);
  });
});
