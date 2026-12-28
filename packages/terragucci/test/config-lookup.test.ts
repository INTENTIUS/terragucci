/** A command run in a folder is the run in the config's directory: the same plan, the same names on the ledger and the same files. */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli";
import { configDirectory } from "../src/config-lookup";
import { setup } from "./apply-helpers";
import { git, tmp, twoRootRepo, write } from "./helpers";

afterEach(() => vi.unstubAllEnvs());

async function run(dir: string, ...argv: string[]): Promise<{ code: number; out: string; err: string[] }> {
  const cwd = process.cwd();
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  process.chdir(dir);
  try {
    const code = await main(argv);
    expect(process.cwd()).toBe(realpathSync(dir));
    return { code, out: out.join("\n"), err };
  } finally {
    process.chdir(cwd);
    log.mockRestore();
    error.mockRestore();
  }
}

/** The repository's directory, times and measured durations taken out of a text. */
const plain = (text: string, at: string): string =>
  text
    .replaceAll(realpathSync(at), "<dir>")
    .replaceAll(at, "<dir>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)/g, "<time>")
    .replace(/"(\w*(?:_ms|Ms|seconds|_s))":\s*[\d.]+/g, '"$1": 0')
    .replace(/\b[\d.]+m?s\b/g, "<took>")
    .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<run>")
    .replace(/\blocal-\d+\b/g, "<run>")
    .replace(/(terragucci-plan-)\w{6}\b/g, "$1<tmp>")
    .replace(/^index [0-9a-f]+\.\.[0-9a-f]+/gm, "index");

/** Every file under `dir` but git's own, with its text. */
function files(dir: string, at: string, from = dir): Record<string, string> {
  return Object.assign({}, ...readdirSync(from).filter((f) => f !== ".git").sort().map((f) => {
    const path = join(from, f);
    return statSync(path).isDirectory() ? files(dir, at, path) : { [relative(dir, path)]: plain(readFileSync(path, "utf-8"), at) };
  })) as Record<string, string>;
}

/** Every file on origin's chant/lifecycle, the gates and the run records, and each change of its locks, which a run releases before it ends. */
function ledger(origin: string, at: string): Record<string, string> {
  if (!git(origin, "branch", "--list", "chant/lifecycle").trim()) return {};
  const paths = git(origin, "ls-tree", "-r", "--name-only", "chant/lifecycle").trim().split("\n");
  return { ...Object.fromEntries(paths.map((p) => [p, plain(git(origin, "show", `chant/lifecycle:${p}`), at)])), "the locks' history": plain(git(origin, "log", "--reverse", "--format=%s", "-p", "chant/lifecycle", "--", "_locks"), at) };
}

const USING = "terragucci: using ../../terragucci.yml; before, a run here used no config";

describe("a run in a folder", () => {
  /** The same line from the config's directory and from a root's own folder, each in a repository of its own at the same commits. */
  async function both(config: string, ...argv: string[]) {
    // One date for both repositories, so their commits have one id.
    vi.stubEnv("GIT_AUTHOR_DATE", "2026-01-01T00:00:00Z");
    vi.stubEnv("GIT_COMMITTER_DATE", "2026-01-01T00:00:00Z");
    const one = async (folder: string) => {
      const { work, origin, bin, log } = setup({ "terragucci.yml": config, "a/main.tf": 'terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "a.tfstate"\n  }\n}\n', "a/docs/notes.md": "notes\n" });
      const at = dirname(work);
      const r = await run(join(work, folder), ...argv.map((a) => (a === "<tofu>" ? bin : a)));
      const calls = existsSync(`${log}.calls`) ? plain(readFileSync(`${log}.calls`, "utf-8"), at) : "";
      return { r, seen: { code: r.code, out: plain(r.out, at), files: files(work, at), ledger: ledger(origin, at), calls } };
    };
    const root = await one(".");
    const folder = await one("a/docs");
    expect(root.r.err.filter((l) => l.includes("using"))).toEqual([]);
    expect(folder.r.err[0]).toBe(USING);
    expect(folder.r.err.slice(1).length).toBe(root.r.err.length);
    return { root: root.seen, folder: folder.seen };
  }

  it("plans the same roots into the same report", async () => {
    const { root, folder } = await both("binary: tofu\n", "drift", "--binary", "<tofu>", "--layers", "a", "--no-cost");
    expect(Object.keys(root.files).filter((f) => f.startsWith("terragucci-report/")).length).toBeGreaterThan(2);
    expect(JSON.parse(root.files["terragucci-report/report.json"]!).roots.map((r: { path: string }) => r.path)).toEqual(["a"]);
    expect(folder).toEqual(root);
  });

  it("writes a plan to the directory --out names from the shell, with the same content", async () => {
    const { root, folder } = await both("binary: tofu\n", "plan", "--out", "out", "--binary", "<tofu>", "--layers", "a", "--no-cost");
    const report = (files: Record<string, string>, dir: string) => Object.fromEntries(Object.entries(files).filter(([f]) => f.startsWith(dir)).map(([f, text]) => [f.slice(dir.length), text]));
    expect(Object.keys(report(root.files, "out/"))).toContain("report.json");
    expect(report(folder.files, "a/docs/out/")).toEqual(report(root.files, "out/"));
    expect(folder.calls).toEqual(root.calls);
    expect(folder.ledger).toEqual(root.ledger);
  });

  it("waits at the same gate, under the same names on the ledger", async () => {
    const { root, folder } = await both("binary: tofu\n", "apply", "--wave", "1", "--layers", "a", "--gate", "always", "--binary", "<tofu>");
    expect(root.code).toBe(3);
    expect(Object.keys(root.ledger)).toContain("_gates/tf-apply.jsonl");
    expect(folder).toEqual(root);
  });

  it("applies the same root, holding the same lock", async () => {
    const { root, folder } = await both("binary: tofu\n", "apply", "--wave", "1", "--layers", "a", "--gate", "never", "--binary", "<tofu>");
    expect(root.code).toBe(0);
    expect(root.calls).toContain("a apply");
    // The lock's grain is the root, by its path from the config.
    expect(root.ledger["the locks' history"]).toMatch(/^\+ +"root a": /m);
    expect(folder).toEqual(root);
  });

  it("writes init's files, the components each workspace member is read from included, beside the config",async () => {
    const { root, folder } = await both("binary: tofu\nforge: github\n", "init", "--no-bucket-check");
    expect(root.code, root.out).toBe(0);
    expect(Object.keys(root.files)).toEqual(expect.arrayContaining([".github/workflows/terragucci.yml", "terragucci.components.json", "chant.config.ts"]));
    expect(folder).toEqual(root);
  });

  it("checks the same config, and names it from the config's directory", async () => {
    const { root, folder } = await both("binary: tofu\nroots: [a]\n", "config", "check", "--json");
    expect(JSON.parse(root.out).results.file).toBe("terragucci.yml");
    expect(folder).toEqual(root);
  });
});

describe("configDirectory", () => {
  const repo = (files: Record<string, string>, gitDir = true): string => {
    const dir = write(realpathSync(tmp()), files);
    if (gitDir) mkdirSync(join(dir, ".git"));
    return dir;
  };

  it("stays where the config is, where a flag names one, and where there is none", () => {
    const dir = repo({ "terragucci.yml": "", "infra/terragucci.yml": "", "infra/dev/x": "", "apps/x": "" });
    expect(configDirectory(["plan"], dir)).toBeUndefined();
    expect(configDirectory(["plan"], join(dir, "infra"))).toBeUndefined();
    // The nearest one is used.
    expect(configDirectory(["plan"], join(dir, "infra/dev"))).toMatchObject({ dir: join(dir, "infra") });
    expect(configDirectory(["plan"], join(dir, "apps"))).toMatchObject({ dir });
    for (const flag of [["--config", "../terragucci.yml"], ["--config=../terragucci.yml"]]) expect(configDirectory(["plan", ...flag], join(dir, "apps"))).toBeUndefined();
    expect(configDirectory(["plan"], join(repo({ "apps/x": "" }), "apps"))).toBeUndefined();
    // Outside a repository a file above is never read.
    expect(configDirectory(["plan"], join(repo({ "terragucci.yml": "", "apps/x": "" }, false), "apps"))).toBeUndefined();
  });

  it("leaves the commands that read the directory they run in", () => {
    const dir = join(repo({ "terragucci.yml": "", "apps/x": "" }), "apps");
    for (const argv of [["auth-provider"], ["guard", "check", "tofu apply"], ["install", "tofu", "1.12.3"], ["help"], []]) expect(configDirectory(argv, dir), argv[0]).toBeUndefined();
  });

  it("writes a file flag's path from the config's directory, and leaves names, globs, versions, URLs and stdin", () => {
    const dir = repo({ "terragucci.yml": "", "infra/dev/key.pub": "" });
    const line = (...argv: string[]) => configDirectory(argv, join(dir, "infra/dev"))!.argv;
    expect(line("plan", "--out", "report", "--root", "infra/*")).toEqual(["plan", "--out", "infra/dev/report", "--root", "infra/*"]);
    expect(line("plan", "--out=../report")).toEqual(["plan", "--out=infra/report"]);
    expect(line("estate", "--out", "../..")).toEqual(["estate", "--out", "."]);
    expect(line("estate", "--out", "/srv/estate")).toEqual(["estate", "--out", "/srv/estate"]);
    expect(line("state", "unlock", "infra/dev")).toEqual(["state", "unlock", "infra/dev"]);
    expect(line("control", "put", "defaults", "--settings", "-")).toEqual(["control", "put", "defaults", "--settings", "-"]);
    expect(line("view", "--reports", "s3://b/p")).toEqual(["view", "--reports", "s3://b/p"]);
    expect(line("view", "--reports", "saved")).toEqual(["view", "--reports", "infra/dev/saved"]);
    expect(line("action", "--from", "d.json")).toEqual(["action", "--from", "infra/dev/d.json"]);
    expect(line("rollout", "vpc", "--from", "1.0.0")).toEqual(["rollout", "vpc", "--from", "1.0.0"]);
    expect(line("approve", "wave-1", "--sign", "key.pub")).toEqual(["approve", "wave-1", "--sign", "infra/dev/key.pub"]);
    expect(line("approve", "wave-1", "--sign", "--dry-run")).toEqual(["approve", "wave-1", "--sign", "--dry-run"]);
    expect(line("import", "atlantis", "atlantis.yaml", "--dry-run")).toEqual(["import", "atlantis", "infra/dev/atlantis.yaml", "--dry-run"]);
    expect(line("import", "atlantis", "--dry-run")).toEqual(["import", "atlantis", "--dry-run"]);
    expect(line("import", "terragrunt-scale", ".")).toEqual(["import", "terragrunt-scale", "infra/dev"]);
    expect(line("import", "hcp", "--organization", "acme")).toEqual(["import", "hcp", "--organization", "acme"]);
  });
});

describe("a directory on the line", () => {
  const line = (...argv: string[]) => {
    const dir = write(realpathSync(tmp()), { "terragucci.yml": "", "infra/dev/x": "" });
    mkdirSync(join(dir, ".git"));
    return configDirectory(argv, join(dir, "infra/dev"))?.argv;
  };

  it.each([
    [["check-root", "."], ["check-root", "infra/dev"]],
    [["check-root", "--binary", "tofu", "../prod"], ["check-root", "--binary", "tofu", "infra/prod"]],
    [["check-root", "app", "--binary=tofu"], ["check-root", "infra/dev/app", "--binary=tofu"]],
    [["check-sources", "."], ["check-sources", "infra/dev"]],
    [["check-sources", "--units"], ["check-sources", "--units"]],
    [["modules", "adopt", "../../modules/vpc", "--root", ".", "--dry-run"], ["modules", "adopt", "modules/vpc", "--root", "infra/dev", "--dry-run"]],
    [["pin", "modules", "--root", "app"], ["pin", "modules", "--root", "infra/dev/app"]],
  ])("is a path from the shell's directory: %j", (typed, runs) => expect(line(...typed)).toEqual(runs));

  it.each([
    [["binary", "."], ["binary", "infra/dev"]],
    [["state", "unlock", "."], ["state", "unlock", "infra/dev"]],
    [["state", "export", "./app"], ["state", "export", "infra/dev/app"]],
    [["approve", "unlock", "../prod", "--plan", "x"], ["approve", "unlock", "infra/prod", "--plan", "x"]],
    [["override", ".", "--rule", "main.x"], ["override", "infra/dev", "--rule", "main.x"]],
    [["action", ".", "action.x.y"], ["action", "infra/dev", "action.x.y"]],
    [["plan", "--root", "."], ["plan", "--root", "infra/dev"]],
    // A name stays the root's, as terragucci.yml spells it.
    [["binary", "infra/prod"], ["binary", "infra/prod"]],
    [["approve", "wave-1"], ["approve", "wave-1"]],
    [["modules", "show", "."], ["modules", "show", "."]],
  ])("is the root there when a root is spelled as a path: %j", (typed, runs) => expect(line(...typed)).toEqual(runs));

  const BIN = '#!/bin/sh\nfor a in "$@"; do case "$a" in -chdir=*) cd "${a#-chdir=}" || exit 9 ;; esac; done\ncase "$*" in\n*validate*) if [ -f bad.tf ]; then echo \'{"valid":false,"error_count":1,"diagnostics":[{"severity":"error","summary":"broken"}]}\'; exit 1; fi; echo \'{"valid":true,"error_count":0,"diagnostics":[]}\' ;;\n*fmt*) pwd ;;\nesac\n';
  const repo = () => {
    const dir = write(realpathSync(twoRootRepo()), { "terragucci.yml": "binary: tofu\n", "app/bad.tf": "resource {\n", "bin/tofu": BIN });
    chmodSync(join(dir, "bin/tofu"), 0o755);
    git(dir, "init", "-q");
    return { dir, bin: join(dir, "bin/tofu") };
  };

  it("check-root . fails on the broken HCL of the folder it runs in", async () => {
    const { dir, bin } = repo();
    const here = await run(join(dir, "app"), "check-root", ".", "--binary", bin);
    expect(here.code).toBe(1);
    expect(here.out).toContain("FAILED app: validate found 1 error(s)");
    expect((await run(join(dir, "network"), "check-root", ".", "--binary", bin)).code).toBe(0);
  });

  it("fmt formats the folder it runs in", async () => {
    const { dir, bin } = repo();
    const r = await run(join(dir, "app"), "fmt", "--binary", bin);
    expect(r).toMatchObject({ code: 0, err: [], out: `terragucci fmt: ${bin} formatted ${join(dir, "app")}` });
  });
});

describe("two config files above the folder", () => {
  it("are refused as they are in one directory, as text and in the envelope", async () => {
    const dir = write(twoRootRepo(), { "terragucci.yml": "", "terragucci.json": "{}" });
    git(dir, "init", "-q");
    const text = await run(join(dir, "app"), "plan");
    expect(text).toMatchObject({ code: 1, err: [expect.stringMatching(/has terragucci\.yml and terragucci\.json; keep one$/)] });
    expect(JSON.parse((await run(join(dir, "app"), "config", "check", "--json")).out)).toMatchObject({ command: "config check", ok: false, results: null });
  });
});
