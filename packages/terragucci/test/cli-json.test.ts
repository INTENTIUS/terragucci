import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANT_EXIT, chantExitName } from "@intentius/chant/exit-codes";
import { main } from "../src/cli";
import { envelope } from "../src/envelope";
import { bareFrom, git, tmp, twoRootRepo, write } from "./helpers";

/** Run the CLI in `dir` and return its exit code and stdout. */
async function run(dir: string, ...argv: string[]): Promise<{ code: number; out: string }> {
  const cwd = process.cwd();
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  process.chdir(dir);
  try {
    return { code: await main(argv), out: lines.join("\n") };
  } finally {
    process.chdir(cwd);
    log.mockRestore();
    err.mockRestore();
  }
}

// A usage error exits 1 under chant's exit-code table (chant#4553), 2 before it.
const USAGE = 1;

/**
 * Compare to test/golden/<name>.json; UPDATE_GOLDEN=1 rewrites it. Paths and temp dirs are not in the output.
 * `next` says the installed chant renders it differently from the published pin's: its golden is then
 * test/golden/chant-next/<name>.json.
 */
function golden(name: string, out: string, next = false): void {
  const path = join(__dirname, "golden", ...(next ? ["chant-next"] : []), `${name}.json`);
  const text = `${JSON.stringify(JSON.parse(out), null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN || !existsSync(path)) writeFileSync(path, text);
  expect(text).toBe(readFileSync(path, "utf-8"));
}

function repo(): string {
  const dir = twoRootRepo();
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", "https://github.com/acme/infra.git");
  return dir;
}

/** A repo's own GitLab pipeline: a job with no stage, which GitLab puts in test. */
const OWN_JOBS = "# The repo's own pipeline.\nvariables:\n  APP: shop\n\nunit-tests:\n  script:\n    - echo the repo's own job ran\n";

afterEach(() => vi.restoreAllMocks());

describe("--json", () => {
  it("init --dry-run lists each root with its reason, and each file with its content", async () => {
    const { code, out } = await run(repo(), "init", "--dry-run", "--binary", "tofu", "--json");
    expect(code).toBe(0);
    golden("init-dry-run", out);
    const j = JSON.parse(out);
    expect(j.results.roots).toEqual([
      { path: "app", reason: "backend s3" },
      { path: "network", reason: "backend s3" },
    ]);
  });

  it("init --dry-run writes nothing", async () => {
    const dir = repo();
    await run(dir, "init", "--dry-run", "--binary", "tofu", "--json");
    expect(existsSync(join(dir, ".github"))).toBe(false);
  });

  it("init --gate on-destroy --dry-run shows gate: on-destructive in terragucci.yml, and an unknown gate or one the config contradicts is a usage error", async () => {
    const dir = repo();
    const { code, out } = await run(dir, "init", "--dry-run", "--binary", "tofu", "--gate", "on-destroy", "--json");
    expect(code).toBe(0);
    const files = JSON.parse(out).results.files as { path: string; status: string; content: string }[];
    expect(files.find((f) => f.path === "terragucci.yml")).toEqual({ path: "terragucci.yml", status: "created", content: "gate: on-destructive\n" });
    // chant's wave jobs read the gate from the waves spec init writes beside the workflow.
    expect(JSON.parse(files.find((f) => f.path === ".chant/op-waves/tf-apply.spec.json")!.content).waves.map((w: { gate: string }) => w.gate)).toEqual(["on-destructive", "on-destructive"]);
    expect(existsSync(join(dir, "terragucci.yml"))).toBe(false);
    expect((await run(dir, "init", "--dry-run", "--binary", "tofu", "--gate", "sometimes")).code).toBe(USAGE);
    write(dir, { "terragucci.yml": "gate: always\n" });
    expect((await run(dir, "init", "--dry-run", "--binary", "tofu", "--gate", "never")).code).toBe(USAGE);
    expect((await run(dir, "init", "--dry-run", "--binary", "tofu", "--gate", "never", "--force")).code).toBe(0);
  });

  it("a root found by a provider block or a glob says so", async () => {
    const dir = write(repo(), { "edge/main.tf": 'provider "aws" {\n  region = "us-east-1"\n}\n' });
    const r = JSON.parse((await run(dir, "init", "--dry-run", "--binary", "tofu", "--json")).out).results.roots;
    expect(r).toContainEqual({ path: "edge", reason: "provider aws" });
    write(dir, { "terragucci.yml": 'roots: ["network"]\n' });
    const g = JSON.parse((await run(dir, "init", "--dry-run", "--binary", "tofu", "--json")).out).results.roots;
    expect(g).toEqual([{ path: "network", reason: "matches roots glob network" }]);
  });

  it("an older spelling runs the command it names, and says the new name on stderr", async () => {
    // No remote: the ledger is this checkout's own.
    const dir = twoRootRepo();
    git(dir, "init", "-q");
    const said: string[] = [];
    const older = async (...argv: string[]): Promise<unknown> => {
      said.length = 0;
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const err = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void said.push(a.join(" ")));
      const cwd = process.cwd();
      process.chdir(dir);
      try {
        await main(argv);
      } finally {
        process.chdir(cwd);
        log.mockRestore();
        err.mockRestore();
      }
      return said[0];
    };
    expect(await older("reconcile")).toBe("terragucci: 'reconcile' is now 'control reconcile'");
    expect(said[1]).toBe("terragucci: control reconcile needs --config <file>");
    expect(await older("relay", "--port", "none")).toBe("terragucci: 'relay' is now 'notify relay'");
    expect(said[1]).toBe("terragucci: terragucci notify relay --port takes a port number");
    write(dir, { "s.yml": "gate: always\n" });
    expect(await older("control", "records", "defaults", "--settings", "s.yml", "--dry-run")).toBe("terragucci: 'control records defaults' is now 'control put defaults'");
    for (const verb of ["put", "import", "retire", "list"]) expect(await older("control", "records", verb)).toBe(`terragucci: 'control records ${verb}' is now 'control ${verb}'`);
    expect(await older("publish", "--config", "none.yml")).toBe("terragucci: 'publish' is now 'release publish'");
    expect(said).toHaveLength(2);
    expect(await older("release", "publish", "--config", "none.yml")).not.toContain("is now");
    expect(await older("rollout", "modules/x", "--mode", "apply", "--config", "none.yml")).toBe("terragucci: --mode apply is now --apply");
    expect(await older("control", "list")).toBeUndefined();
    expect(await older("stage", "tf-plan", "--parallelism", "0")).toBe("terragucci: 'stage tf-plan' is now 'plan --out <dir>'");
    expect(said[1]).toContain("--parallelism");
    expect(await older("stage", "tf-apply", "--wave", "1")).toBe("terragucci: 'stage tf-apply' is now 'apply'");
    expect(said[1]).toBe("terragucci: apply needs --wave <n> and --layers <a,b;c>");
    expect(await older("stage", "--parallelism", "0", "tf-drift")).toBe("terragucci: 'stage tf-drift' is now 'drift'");
    expect(await older("ci", "check")).toBe("terragucci: 'ci check' is now 'check'");
    expect(await older("unlock-state")).toBe("terragucci: 'unlock-state' is now 'state unlock'");
    expect(said[1]).toBe("terragucci: state unlock takes one root: state unlock <root>");
    expect(await older("guard", "--config", "none.yml")).toBe("terragucci: 'guard' is now 'guard install'");
    expect(await older("control", "reconcile", "--mode", "apply")).toBe("terragucci: --mode apply is now --apply");
    // --project names a control repo's project there, so it is never read as --env.
    expect(await older("config", "identities", "--project", "x", "--config", "none.yml")).not.toContain("is now");
    for (const now of [["plan", "--parallelism", "0"], ["apply", "--wave", "1"], ["drift", "--parallelism", "0"]]) {
      expect(await older(...now), now[0]).not.toContain("is now");
      expect(said).toHaveLength(1);
    }
  });

  it("control put, list and retire print the envelope under their own names", async () => {
    const dir = write(twoRootRepo(), { "s.yml": "gate: always\n" });
    git(dir, "init", "-q");
    const put = JSON.parse((await run(dir, "control", "put", "defaults", "--settings", "s.yml", "--json")).out);
    expect(put).toMatchObject({ command: "control put", exit: 0, results: { status: "created" } });
    const project = JSON.parse((await run(dir, "control", "put", "github.com/acme/shop", "--settings", "s.yml", "--json")).out);
    expect(project).toMatchObject({ command: "control put", results: { status: "created" } });
    const list = JSON.parse((await run(dir, "control", "list", "--json")).out);
    expect(list).toMatchObject({ command: "control list", exit: 0 });
    expect(list.results.map((e: { project?: string; entry: string }) => e.project ?? e.entry).sort()).toEqual(["defaults", "github.com/acme/shop"]);
    expect(JSON.parse((await run(dir, "control", "retire", "--json")).out)).toMatchObject({ command: "control retire", exit: USAGE, results: null });
  });

  it("reconcile without a control repo config is a usage error", async () => {
    const { code, out } = await run(repo(), "control", "reconcile", "--json");
    expect(code).toBe(USAGE);
    golden("reconcile-usage", out, true);
  });

  it("reconcile --json reports each project", async () => {
    const dir = write(tmp(), { "terragucci.yml": `defaults:\n  binary: tofu\nprojects:\n  github.com/acme/infra:\n    url: ${bareFrom(twoRootRepo())}\n` });
    const { code, out } = await run(dir, "reconcile", "--json");
    expect(code).toBe(0);
    golden("reconcile-dry-run", out);
  });

  it("init --dry-run in a GitLab repo with its own .gitlab-ci.yml writes the jobs beside it and adds the include", async () => {
    const dir = twoRootRepo();
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", "git@gitlab.com:acme/infra.git");
    write(dir, { ".gitlab-ci.yml": OWN_JOBS });
    const { code, out } = await run(dir, "init", "--dry-run", "--binary", "tofu", "--json");
    expect(code).toBe(0);
    golden("init-gitlab-own-jobs", out);
  });

  it("reconcile --json on a GitLab project with its own .gitlab-ci.yml adds the include and keeps its jobs", async () => {
    const project = write(twoRootRepo(), { ".gitlab-ci.yml": OWN_JOBS });
    const dir = write(tmp(), { "terragucci.yml": `defaults:\n  binary: tofu\nprojects:\n  gitlab.example.com/platform/network:\n    url: ${bareFrom(project)}\n` });
    const { code, out } = await run(dir, "reconcile", "--json");
    expect(code).toBe(0);
    golden("reconcile-gitlab-own-jobs", out);
  });

  it("plan with no match is a usage error", async () => {
    const { code, out } = await run(repo(), "plan", "--root", "nope", "--json");
    expect(code).toBe(USAGE);
    golden("plan-usage", out, true);
  });

  it("config check passes a good file", async () => {
    const dir = write(repo(), { "terragucci.yml": "binary: tofu\nforge: github\n" });
    const { code, out } = await run(dir, "config", "check", "--json");
    expect(code).toBe(0);
    golden("config-check-ok", out);
  });

  it("config check lists every problem", async () => {
    const dir = write(repo(), { "terragucci.yml": "binary: nope\nforge: svn\nbogus: 1\n" });
    const { code, out } = await run(dir, "config", "check", "--json");
    expect(code).toBe(USAGE);
    golden("config-check-problems", out, true);
    expect(JSON.parse(out).results.problems).toHaveLength(3);
  });

  it("config check asks apply before merge on GitLab for comments and a merge token, named in the config or detected from the repo", async () => {
    for (const files of [{ "terragucci.yml": "forge: gitlab\napply:\n  when: pull-request\n" }, { "terragucci.yml": "apply:\n  when: pull-request\n", ".gitlab-ci.yml": "# x\n" }] as Record<string, string>[]) {
      const { code, out } = await run(write(repo(), files), "config", "check", "--json");
      expect(code).toBe(USAGE);
      const problems = JSON.parse(out).results.problems.join("\n");
      expect(problems).toMatch(/apply\.when: pull-request on GitLab needs comments: <cron>/);
      expect(problems).toMatch(/apply\.when: pull-request on GitLab needs apply\.merge_token_env/);
    }
    const ok = await run(write(repo(), { "terragucci.yml": "forge: gitlab\ncomments: \"*/5 * * * *\"\napply:\n  when: pull-request\n  merge_token_env: MERGE_TOKEN\n" }), "config", "check", "--json");
    expect(ok.code).toBe(0);
    const { code } = await run(write(repo(), { "terragucci.yml": "apply:\n  when: pull-request\n", ".forgejo/workflows/x.yml": "# x\n" }), "config", "check", "--json");
    expect(code).toBe(0);
  });

  it("config check without --json prints text", async () => {
    const dir = write(repo(), { "terragucci.yml": "binary: tofu\n" });
    const { code, out } = await run(dir, "config", "check");
    expect(code).toBe(0);
    expect(out).toBe("terragucci.yml: ok\napproval: ledger (the default)");
  });

  it("config check names itself in the envelope when it cannot run", async () => {
    const { code, out } = await run(repo(), "config", "--json");
    const e = JSON.parse(out);
    expect(code).toBe(USAGE);
    expect(e.command).toBe("config check");
    expect(e.results).toBeNull();
  });

  it("--json on a command without it is refused", async () => {
    const { code, out } = await run(repo(), "profiles", "--json");
    expect(code).toBe(USAGE);
    expect(JSON.parse(out).error).toMatch(/not available on profiles/);
  });
});

describe("exit codes", () => {
  it("the help text lists every code in chant's table, and no other", async () => {
    const { out } = await run(tmp(), "help");
    const line = out.split("\n").find((l) => l.startsWith("Exit codes: "))!;
    const listed = line.slice("Exit codes: ".length).split("; ").map((part) => Number(part.split(" ")[0]));
    expect(listed).toEqual(Object.values(CHANT_EXIT));
    expect(line).toContain("1 one or more projects or roots failed, or a usage or config error");
    expect(line).toContain("2 drift found");
  });

  it("the envelope names each code as chant does, with 0 as ok", () => {
    for (const code of Object.values(CHANT_EXIT)) expect(envelope("plan", code, {}).status).toBe(code === 0 ? "ok" : chantExitName(code));
    expect(envelope("plan", 2, {}).status).toBe("drift");
    // The code is `exitCode`, and `exit` as before.
    expect(envelope("plan", 3, {})).toEqual({ schema: 1, command: "plan", ok: false, exit: 3, exitCode: 3, status: "waiting", results: {} });
  });
});
