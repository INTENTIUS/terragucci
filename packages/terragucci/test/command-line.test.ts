/** A flag a command does not take is a usage error: exit 1, as the help states, with nothing run or written (src/command-line.ts). */
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { USAGE } from "../src/cli";
import { COMMAND_FLAGS, ownedByChant, parseLine, unknownFlags } from "../src/command-line";
import { cli } from "./cli-run";
import { git, twoRootRepo, write } from "./helpers";

const repo = () => {
  const dir = write(twoRootRepo(), { "terragucci.yml": "forge: github\nbinary: tofu\n" });
  git(dir, "init", "-q", "-b", "main");
  return dir;
};
/** Each command the table names, and each line chant reads. */
const LINES = [...Object.keys(COMMAND_FLAGS), "promote --to dev", "rollback dev --release r1", "query runs", "audit approvals", "check", "run wave", "run resume", "components pr-post", "commit prepare", "ci evidence sign", "reject a b", "release cut auto", "pipeline artifacts publish", "pause dev", "resume dev", "workspace ref-gate status", "agent prepare"];

describe("an unknown flag", () => {
  it.each(LINES.filter((l) => l !== "help"))("is refused on %s", async (line) => {
    const dir = repo();
    const before = readdirSync(dir).sort();
    const r = await cli(dir, [...line.split(" "), "--bogus"]);
    expect(r.code, r.out).toBe(1);
    expect(r.err).toMatch(/does not take --bogus|unknown argument --bogus/);
    expect(readdirSync(dir).sort()).toEqual(before);
  });

  it("is named with the flags the command takes, and in the envelope", async () => {
    const dir = repo();
    expect((await cli(dir, ["init", "--dryrun"])).err).toContain("terragucci: init does not take --dryrun; it takes --forge, --binary");
    expect(JSON.parse((await cli(dir, ["init", "--bogus=1", "--json"])).out)).toMatchObject({ command: "init", ok: false, exitCode: 1, results: null, error: expect.stringContaining("--bogus") });
  });

  it("leaves a command line guard check is asked about alone", async () => {
    expect((await cli(repo(), ["guard", "check", "tofu", "plan", "--bogus"])).code).toBe(0);
  });
});

describe("the flags a command takes", () => {
  /** Each usage line of the help, split where it shows two forms, with the flags it names. */
  const usage = USAGE.split("\n").filter((l) => l.startsWith("  terragucci ")).flatMap((l) => {
    const [head = ""] = l.trim().split(/ {3}/);
    const words = head.replace(/^terragucci /, "").split(" ").map((w) => w.split("|")[0]!);
    const args = words.slice(1).filter((w) => /^[a-z]/.test(w)).slice(0, 1);
    return [{ line: head, cmd: words[0]!, args, flags: Object.fromEntries([...head.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((m) => [m[1]!, true as const])) }];
  });

  it("are every flag its usage line shows", () => {
    expect(usage.length).toBeGreaterThan(80);
    for (const u of usage) if (!ownedByChant(u)) expect(unknownFlags(u), u.line).toBeUndefined();
  });

  it("prints the help for --help, and runs nothing", async () => {
    const dir = repo();
    for (const line of [["init", "--help"], ["plan", "--help"], ["rollback", "--help"]]) expect(await cli(dir, line)).toMatchObject({ code: 0, out: USAGE });
    expect(readdirSync(dir)).not.toContain("terragucci.components.json");
  });

  it("leaves the word after a switch an argument", () => {
    expect(parseLine(["approve", "--no-resume", "wave-1"])).toMatchObject({ args: ["wave-1"], flags: { "no-resume": true } });
    expect(parseLine(["pin", "--providers", "modules"]).args).toEqual(["modules"]);
  });
});
