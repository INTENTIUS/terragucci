// apply.approval: pull-request (chant#4550): one approval of a pull request's
// plans covers every wave of its merge. The plan job keeps the change set and
// names the command, the approver's CLI reads it from the forge and stores it
// with the approval, and chant's step applies a wave while the change set
// covers its plan.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseYAML } from "@intentius/chant/yaml";
import { applyWave, parseLedger } from "../src/apply";
import { approvePullRequest } from "../src/approve";
import { approverForgeEnv, describeChangeSet, pullRequestApproval } from "../src/approve-pull-request";
import { chantConfigText, CHANT_CONFIG } from "../src/chant-config";
import { waveCallArgv, WAVES_SPEC, wavesSpecText, wavesStepSpec } from "../src/chant-waves";
import { validateConfig } from "../src/config";
import type { Fetch } from "../src/forge";
import { reportChangeSet, type RootInput } from "../src/report/build";
import { runStage } from "../src/report/stage";
import { CHANGE_SET_FILE } from "../src/report/store";
import type { Origin } from "../src/resume";
import { wavesSpecAt } from "../src/waves-spec";
import { setup } from "./apply-helpers";
import { git, tmp, write } from "./helpers";

const YML = "forge: github\nroots: [a]\napply:\n  approval: pull-request\n";
const plan = (input: string, action = "create") => ({ format_version: "1.2", resource_changes: [{ address: "terraform_data.x", mode: "managed", type: "terraform_data", name: "x", change: { actions: [action], before: null, after: { input }, after_unknown: {} } }] });
const DOC = reportChangeSet([{ path: "a", plan: plan("1") } as unknown as RootInput]);
const parseConfig = (yml: string) => validateConfig(parseYAML(yml), "terragucci.yml");
const config = parseConfig(YML);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("apply.approval", () => {
  const check = (yml: string) => () => parseConfig(yml);

  it("takes per-wave and pull-request, and names both for another value", () => {
    expect(check("apply:\n  approval: per-wave\n")).not.toThrow();
    expect(check(YML)).not.toThrow();
    expect(check("apply:\n  approval: once\n")).toThrow(/per-wave.*pull-request/s);
  });

  it("refuses pull-request beside a rule it would pass over", () => {
    for (const beside of ["approval: pr-review", "approval: sealed", "approval: { mode: ledger, require_signed: true }"]) expect(check(`${YML}${beside}\n`), beside).toThrow(/apply\.approval/);
    expect(check("forge: github\napply:\n  when: pull-request\n  approval: pull-request\n")).toThrow(/apply\.approval/);
  });

  it("goes with approval_rules under approval: ledger, and asks for it when approval is unset", () => {
    const rules = 'approval_rules:\n  - { roots: ["a"], count: 2 }\n';
    expect(check(`${YML}approval: ledger\n${rules}`)).not.toThrow();
    expect(check(`${YML}${rules}`)).toThrow(/set approval to ledger/);
    expect(check(`${YML}approval: ledger\napproval_rules:\n  - { roots: ["a"], roles: [platform] }\n`)).toThrow(/ledger does not prove/);
  });
});

describe("the waves' rules at base", () => {
  /** What chant reads for a wave, with `yml` as terragucci.yml at base. */
  const specOf = async (yml: string) => {
    const spec = wavesSpecText(wavesStepSpec({ waves: [["a"]], gate: "on-destructive", approval: "ledger", call: waveCallArgv, migrations: false }));
    const { work } = setup({ "terragucci.yml": yml, "a/main.tf": "", [CHANT_CONFIG]: chantConfigText(["a"], "tofu"), [WAVES_SPEC]: spec });
    return wavesSpecAt(work, { at: "HEAD", env: {}, log: () => {} });
  };

  it("say pull-request with the key, and stay as they are without it", async () => {
    const on = (await specOf(YML))!;
    expect(on.waves.map((w) => w.approval)).toEqual(["pull-request"]);
    expect(on.approvals?.pullRequest).toEqual({ gate: "pull-request" });
    const plain = JSON.stringify(await specOf("forge: github\nroots: [a]\n"));
    expect(plain).not.toContain("pull-request");
    expect(JSON.stringify(await specOf("forge: github\nroots: [a]\napply:\n  approval: per-wave\n"))).toBe(plain);
  });
});

describe("terragucci approve pull-request", () => {
  const HEAD = "a".repeat(40);
  const said = (): { lines: string[]; log: (l: string) => void } => {
    const lines: string[] = [];
    return { lines, log: (l) => void lines.push(l) };
  };

  it("names the roots, and every destroy and replacement", () => {
    expect(describeChangeSet(DOC)).toEqual(["  roots: a", "  destroys and replaces nothing"]);
    expect(describeChangeSet(reportChangeSet([{ path: "a", plan: plan("1", "delete") } as unknown as RootInput]))).toContain("  destroys a: terraform_data.x");
  });

  it("needs the number, the digest and the setting", async () => {
    const { log } = said();
    await expect(pullRequestApproval(tmp(), { target: "x", plan: DOC.digest, config, log }, true)).rejects.toThrow(/pull request's number/);
    await expect(pullRequestApproval(tmp(), { target: "7", config, log }, true)).rejects.toThrow(/--plan <digest>/);
    await expect(pullRequestApproval(tmp(), { target: "7", plan: DOC.digest, config: {}, log }, true)).rejects.toThrow(/apply\.approval/);
  });

  it("refuses another digest, and a change set edited after its digest", async () => {
    const dir = write(tmp(), { [CHANGE_SET_FILE]: JSON.stringify(DOC) });
    const a = said();
    expect((await pullRequestApproval(tmp(), { target: "7", plan: "jcs1-sha256:00", report: dir, config, log: a.log }, true)).args).toBeUndefined();
    expect(a.lines.join("\n")).toContain("Its plans moved since that digest");
    writeFileSync(join(dir, CHANGE_SET_FILE), JSON.stringify({ ...DOC, entries: [] }));
    const b = said();
    expect((await pullRequestApproval(tmp(), { target: "7", plan: DOC.digest, report: dir, config, log: b.log }, true)).args).toBeUndefined();
    expect(b.lines.join("\n")).toContain("does not match its digest");
  });

  /** A forge whose pull request 7 has one finished plan, with the change set in its report. */
  function forge(kind: Origin["forge"], tokens: string[]): Fetch {
    const out = join(tmp(), "report.zip");
    execFileSync("python3", ["-c", "import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],'w')\nz.writestr(sys.argv[2],sys.argv[3])\nz.close()", out, CHANGE_SET_FILE, JSON.stringify(DOC)]);
    const zip = readFileSync(out);
    const run = { id: 5, event: "pull_request", trigger_event: "pull_request", path: ".github/workflows/terragucci.yml", workflow_id: "terragucci.yml", head_sha: HEAD, commit_sha: HEAD, status: kind === "forgejo" ? "success" : "completed", conclusion: "success", pull_requests: [{ number: 7 }] };
    const job = { id: 9, name: "plan", status: kind === "github" ? "completed" : "success", conclusion: "success" };
    return (async (url: string, init?: { headers?: Record<string, string> }) => {
      const h = new Headers(init?.headers);
      tokens.push(h.get("authorization") ?? h.get("private-token") ?? h.get("job-token") ?? "");
      const u = new URL(url);
      const p = u.pathname.replace(/^\/api\/v[134]/, "");
      const later = Number(u.searchParams.get("page") ?? "1") > 1;
      const json = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
      if (p.endsWith("/zip")) return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) };
      if (p.endsWith(`/artifacts/terragucci-report/${CHANGE_SET_FILE}`)) return json(JSON.stringify(DOC));
      if (/\/pulls\/7$/.test(p)) return json({ number: 7, state: "open", title: "t", body: "", base: { ref: "main", sha: "b".repeat(40) }, head: { ref: "x", sha: HEAD }, user: { login: "ada" } });
      if (/\/merge_requests\/7$/.test(p)) return json({ iid: 7, state: "opened", title: "t", description: "", sha: HEAD, source_branch: "x", target_branch: "main", author: { username: "ada" } });
      if (/\/jobs$/.test(p)) return json(kind === "gitlab" ? (later ? [] : [job]) : { jobs: later ? [] : [job], total_count: 1 });
      if (/\/artifacts$/.test(p)) return json({ artifacts: later ? [] : [{ id: 3, name: "terragucci-report", expired: false, workflow_run: { id: 5 } }], total_count: 1 });
      if (/\/pipelines$/.test(p)) return json(later ? [] : [{ id: 5, sha: HEAD, ref: "refs/merge-requests/7/head", source: "merge_request_event", status: "success" }]);
      if (/\/actions\/runs$/.test(p)) return json({ workflow_runs: later ? [] : [run], total_count: 1 });
      if (/\/actions\/runs\/5$/.test(p)) return json(run);
      return { ok: false, status: 404, headers: new Headers(), json: async () => ({}), text: async () => `no ${p}` };
    }) as unknown as Fetch;
  }

  it.each([
    ["github", { GH_TOKEN: "mine" }],
    ["forgejo", { FORGEJO_TOKEN: "mine" }],
    ["gitlab", { GITLAB_TOKEN: "mine" }],
  ] as const)("reads the change set of the head's plan on %s with the approver's token", async (kind, env) => {
    const host = kind === "github" ? "github.com" : `${kind}.test`;
    const origin: Origin = { forge: kind, host, web: `https://${host}`, path: "o/r" };
    const tokens: string[] = [];
    const { lines, log } = said();
    const r = await pullRequestApproval(tmp(), { target: "7", plan: DOC.digest, origin, config, env, fetch: forge(kind, tokens), log }, true);
    expect(r, lines.join("\n")).toEqual({ pr: 7, args: ["approve", "tf-apply", "pull-request", "--plan", DOC.digest] });
    expect(lines).toContain("  roots: a");
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((t) => t.includes("mine"))).toBe(true);
    expect(approverForgeEnv(origin, "mine").TG_TOKEN).toBe("mine");
  });

  it("says which variable holds the token when there is none", async () => {
    const { lines, log } = said();
    expect((await pullRequestApproval(tmp(), { target: "7", plan: DOC.digest, origin: { forge: "gitlab", host: "g", web: "https://g", path: "o/r" }, config, env: {}, log }, true)).args).toBeUndefined();
    expect(lines.join("\n")).toContain("GITLAB_TOKEN");
  });
});

describe("a merge under the pull request's approval", () => {
  const files = { "terragucci.yml": `${YML}gate: always\n`, "a/main.tf": 'resource "terraform_data" "x" {\n  input = 1\n}\n', [CHANT_CONFIG]: chantConfigText(["a"], "tofu") };

  /** The forge as the wave's job reads it: the commit applied is pull request 7's merge, opened by `author`. */
  function merged(author: string): void {
    const answers: Record<string, unknown> = {
      pulls: [{ number: 7, merged_at: "x" }],
      "7": { number: 7, head: { sha: "c".repeat(40) }, user: { login: author } },
      reviews: [],
      commits: [],
    };
    for (const [k, v] of Object.entries({ GITHUB_REPOSITORY: "acme/infra", GITHUB_API_URL: "https://api.test", GITHUB_SERVER_URL: "https://github.com", GITHUB_TOKEN: "t", CHANT_FORGE_TOKEN: "t" })) vi.stubEnv(k, v);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const last = new URL(String(url)).pathname.split("/").at(-1)!;
      return last in answers ? new Response(JSON.stringify(answers[last])) : new Response("{}", { status: 404 });
    });
  }

  /** Plan the pull request, approve what its note names, and hand back the wave's options. */
  async function approved(more = "", actors = ["alice"], author = "ada") {
    const s = setup({ ...files, "terragucci.yml": `${files["terragucci.yml"]}${more}` });
    // The wave's own fixture plan has no format version, which the plan's report leaves alone.
    writeFileSync(join(process.env.PLANS!, "a.json"), JSON.stringify(plan("1")));
    const out = join(tmp(), "report");
    await runStage("tf-plan", s.work, { binary: s.bin, layers: [["a"]], gate: "always", out, env: { ...process.env, TG_PR: "7" } } as Parameters<typeof runStage>[2], () => {});
    const doc = JSON.parse(readFileSync(join(out, CHANGE_SET_FILE), "utf-8")) as { digest: string };
    expect(readFileSync(join(out, "note.md"), "utf-8")).toContain(`terragucci approve pull-request 7 --plan ${doc.digest}`);
    git(s.work, "config", "user.name", "alice");
    git(s.work, "config", "user.email", "alice@example.com");
    const by = async (actor: string): Promise<void> => {
      const lines: string[] = [];
      const done = await approvePullRequest(s.work, { target: "7", plan: doc.digest, report: out, actor, log: (l) => void lines.push(l) });
      expect(done.code, lines.join("\n")).toBe(0);
    };
    for (const actor of actors) await by(actor);
    merged(author);
    const opts = { wave: 1, layers: [["a"]], binary: s.bin, gate: "always" as const, env: { ...process.env } };
    return { ...s, opts, doc, by };
  }

  it("leaves out the approval of the pull request's own author", { timeout: 120_000 }, async () => {
    const { work, log, opts } = await approved("", ["github:alice"], "alice");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    expect(await applyWave(work, opts), lines.join("\n")).toBe(3);
    expect(lines.join("\n")).toContain("the pull request's approval does not cover it");
    expect(existsSync(log)).toBe(false);
  });

  it("counts the people a rule of approval_rules asks for", { timeout: 180_000 }, async () => {
    const { work, log, opts, by } = await approved('approval: ledger\napproval_rules:\n  - { roots: ["a"], count: 2, not_author: false }\n', ["github:alice"]);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    expect(await applyWave(work, opts), lines.join("\n")).toBe(3);
    expect(existsSync(log)).toBe(false);
    await by("github:bob");
    expect(await applyWave(work, opts), lines.join("\n")).toBe(0);
    expect(readFileSync(log, "utf-8")).toContain("applied a");
  });

  it("passes --sign to chant, for a rule that counts signed approvals", async () => {
    const { work } = setup(files);
    const report = write(tmp(), { [CHANGE_SET_FILE]: JSON.stringify(DOC) });
    const line = async (sign?: string | true) => (await approvePullRequest(work, { target: "7", plan: DOC.digest, report, actor: "alice", ...(sign ? { sign } : {}), dryRun: true, log: () => {} })).command;
    expect(await line()).not.toContain("--sign");
    expect(await line(true)).toMatch(/--actor alice --sign$/);
    expect(await line("key.pub")).toMatch(/--sign key\.pub$/);
  });

  it("applies the wave whose plan the approval covers", { timeout: 120_000 }, async () => {
    const { work, origin, log, opts, doc } = await approved();
    const ledger = parseLedger(git(origin, "show", "chant/lifecycle:_gates/tf-apply.jsonl"));
    expect(ledger.resolutions.map((r) => [r.gate, r.planDigest])).toEqual([["pull-request", doc.digest]]);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    expect(await applyWave(work, opts), lines.join("\n")).toBe(0);
    expect(readFileSync(log, "utf-8")).toContain("applied a");
  });

  it("holds a wave whose plan moved at its own gate", { timeout: 120_000 }, async () => {
    const { work, origin, log, opts } = await approved();
    writeFileSync(join(process.env.PLANS!, "a.json"), JSON.stringify(plan("2")));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    expect(await applyWave(work, opts), lines.join("\n")).toBe(3);
    expect(existsSync(log)).toBe(false);
    expect(parseLedger(git(origin, "show", "chant/lifecycle:_gates/tf-apply.jsonl")).pending.map((p) => p.gate)).toEqual(["wave-1"]);
  });

  it("keeps no change set without the key", async () => {
    const s = setup({ ...files, "terragucci.yml": "forge: github\nroots: [a]\ngate: always\n" });
    writeFileSync(join(process.env.PLANS!, "a.json"), JSON.stringify(plan("1")));
    const out = join(tmp(), "report");
    await runStage("tf-plan", s.work, { binary: s.bin, layers: [["a"]], out, env: { ...process.env, TG_PR: "7" } }, () => {});
    expect(existsSync(join(out, CHANGE_SET_FILE))).toBe(false);
    expect(readFileSync(join(out, "note.md"), "utf-8")).not.toContain("approve pull-request");
  });
});
