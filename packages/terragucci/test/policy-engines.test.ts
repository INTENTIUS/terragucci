// The plan engines (terragucci#1578): `engine: chant` runs `chant plan policy`
// over the root's `show -json`, `engine: choudoufu` runs `choudoufu
// policy-check`. A denial fails the root as a conftest deny does, and every
// other outcome fails it closed with the engine's own words.
//
// The chant tests run the chant installed in node_modules. The choudoufu
// contract tests run test/fixtures/policy-three-ways/fake-choudoufu, and the
// real binary too when TG_TEST_CHOUDOUFU names one. The guide's check through
// conftest and opa runs when TG_TEST_CONFTEST and TG_TEST_OPA name them (or
// they are on the path).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkPolicyTests } from "../src/check";
import { resolveProject, validateConfig } from "../src/config";
import { buildReport } from "../src/report/build";
import {
  checkPlan,
  checkPlans,
  defaultPolicyExec,
  EXEC_OUTPUT_LIMIT,
  installedChant,
  PLAN_ENGINE_OUTPUT_LIMIT,
  planEngineBinary,
  planRuleId,
  planVerdict,
  stageChantPolicy,
  trustedPolicy,
  type PolicyOptions,
  type PolicyPipe,
  type PolicyPipeRun,
} from "../src/report/policy";
import { tmp, write } from "./helpers";

const FIXTURES = join(import.meta.dirname, "fixtures/policy-three-ways");
const MODULES = join(import.meta.dirname, "../../../node_modules");
const FAKE = join(FIXTURES, "fake-choudoufu");
const fixture = (rel: string): string => readFileSync(join(FIXTURES, rel), "utf-8");
const DENIED_PLAN = fixture("plan-0644.json");
const PASSING_PLAN = fixture("plan-0600.json");
const HCL = fixture("hcl/file_permission.policy.hcl");
const TS = fixture("ts/file_permission.ts");
const REGO = fixture("rego/file_permission.rego");
const MESSAGE = 'local_file must have file_permission "0600"';
/** choudoufu's id for the guide's .policy.hcl rule, escaped (planRuleId). */
const HCL_ID = "file_permission.policy.hcl:%20resource_policy%20%22local_file%22%20%22file_permission%22";
/** The line a plan engine's denial ends with: it is hard-mandatory, and why (#1583). */
const HARD = (engine: string, rule: string) => `${rule} is hard-mandatory (engine ${engine} reports no enforcement level, so terragucci reads every denial it gives as hard-mandatory): no override, approval or agent action can pass it`;

const found = (name: string, env: string | undefined, args: string[]): string | undefined => {
  const bin = env || name;
  return spawnSync(bin, args, { encoding: "utf-8" }).status === 0 ? bin : undefined;
};
const OPA = found("opa", process.env.TG_TEST_OPA, ["version"]);
const CONFTEST = found("conftest", process.env.TG_TEST_CONFTEST, ["--version"]);
const REAL_CHOUDOUFU = process.env.TG_TEST_CHOUDOUFU || undefined;
const CHANT = "cli" in installedChant();

/** What `terragucci config check` says of a policy key. */
const problemsOf = (policy: object): string[] => {
  try {
    validateConfig({ policy }, "terragucci.yml");
    return [];
  } catch (e) {
    return (e as { problems?: string[] }).problems ?? [(e as Error).message];
  }
};

/** A pipe that answers every run with `run`, and keeps what it was asked. */
function answering(run: PolicyPipeRun | ((args: string[]) => PolicyPipeRun)): { pipe: PolicyPipe; calls: { file: string; args: string[]; stdin: string; timeoutMs: number }[] } {
  const calls: { file: string; args: string[]; stdin: string; timeoutMs: number }[] = [];
  const pipe: PolicyPipe = async (file, args, _cwd, stdin, timeoutMs) => {
    calls.push({ file, args, stdin, timeoutMs });
    return typeof run === "function" ? run(args) : run;
  };
  return { pipe, calls };
}

const doc = (denials: object[] = [], warnings: object[] = []) => `${JSON.stringify({ denials, warnings })}\n`;
const D = { rule: "file_permission", resource: "local_file.key", message: MESSAGE };
const EXPERIMENTAL = "Warning: policy-check is experimental\n";

/** A repo whose node_modules is this checkout's, as a user's repo with chant's terraform lexicon installed has it. */
function tsRepo(files: Record<string, string>): string {
  const repo = write(tmp(), files);
  symlinkSync(MODULES, join(repo, "node_modules"), "dir");
  return repo;
}

describe("the plan verdict", () => {
  it("reads exactly {denials, warnings} of {rule, resource, message}", () => {
    expect(planVerdict(doc([D], [{ ...D, message: "advice" }]))).toEqual({ denials: [D], warnings: [{ ...D, message: "advice" }] });
    expect(planVerdict(doc())).toEqual({ denials: [], warnings: [] });
  });

  it("refuses anything else, naming what is wrong", () => {
    const problem = (s: string) => (planVerdict(s) as { problem: string }).problem;
    expect(problem("")).toMatch(/printed nothing/);
    expect(problem(`${doc()}${doc()}`)).toMatch(/not one JSON document/);
    expect(problem("[]")).toMatch(/not a JSON object/);
    expect(problem(JSON.stringify({ denials: [] }))).toMatch(/lacks the denials and warnings/);
    expect(problem(JSON.stringify({ denials: [], warnings: [], holds: [] }))).toMatch(/"holds", which terragucci does not read/);
    expect(problem(doc([{ ...D, level: "deny" }]))).toMatch(/denials\[0\] has "level"/);
    expect(problem(doc([{ rule: "r", message: "m" }]))).toMatch(/denials\[0\]\.resource/);
    expect(problem(doc([], [{ ...D, message: "" }]))).toMatch(/warnings\[0\]\.message/);
    expect(problem(doc([{ ...D, rule: " " }]))).toMatch(/denials\[0\]\.rule/);
  });

  it("makes each engine's rule one word, and keeps distinct rules distinct (#1583)", () => {
    expect(planRuleId("file_permission")).toBe("file_permission");
    expect(planRuleId('file_permission.policy.hcl: resource_policy "local_file" "file_permission"')).toBe("file_permission.policy.hcl:%20resource_policy%20%22local_file%22%20%22file_permission%22");
    expect(planRuleId("a, b")).toBe("a%2C%20b");
    // Rules the old id collapsed into one: f.policy.hcl:resource_policy.a.b.c.
    const rules = ['f.policy.hcl: resource_policy "a b" "c"', 'f.policy.hcl: resource_policy "a" "b c"', 'f.policy.hcl: resource_policy "a.b" "c"', "f.policy.hcl:resource_policy.a.b.c", "a%20b", "a b", "é"];
    const ids = rules.map(planRuleId);
    expect(new Set(ids).size).toBe(rules.length);
    for (const id of ids) expect(id).toMatch(/^[^\s,]+$/);
    expect(planRuleId("é")).toBe("%C3%A9");
  });
});

describe("engine: choudoufu, the contract", () => {
  const settings = { engine: "choudoufu" as const, path: "hcl" };
  const run = (r: PolicyPipeRun, extra: object = {}) => {
    const a = answering(r);
    return { a, verdict: checkPlan("choudoufu", { ...settings, ...extra }, "/repo", DENIED_PLAN, { pipe: a.pipe, timeoutMs: 1234 }) };
  };

  it("hands policy-check the directory and the plan on stdin, with -json and nothing else", async () => {
    const { a, verdict } = run({ status: 0, stdout: doc(), stderr: EXPERIMENTAL });
    expect(await verdict).toEqual({ violations: [] });
    expect(a.calls).toEqual([{ file: "choudoufu", args: ["policy-check", "-policies=/repo/hcl", "-json"], stdin: DENIED_PLAN, timeoutMs: 1234 }]);
  });

  it("maps namespace to -policy-package", async () => {
    const { a, verdict } = run({ status: 0, stdout: doc(), stderr: "" }, { namespace: "terraform.plan" });
    await verdict;
    expect(a.calls[0].args).toEqual(["policy-check", "-policies=/repo/hcl", "-policy-package=terraform.plan", "-json"]);
  });

  it("reads exit 1 with a document as a denial, the experimental warning on stderr no failure", async () => {
    const rule = 'file_permission.policy.hcl: resource_policy "local_file" "file_permission"';
    const { verdict } = run({ status: 1, stdout: doc([{ ...D, rule }], [{ rule: "advice", resource: "", message: "tag it" }]), stderr: EXPERIMENTAL });
    expect(await verdict).toEqual({ violations: [`local_file.key: ${MESSAGE}`], rules: [HCL_ID], hard: [HCL_ID], warnings: ["tag it"] });
  });

  it("reads exit 0 with warnings as a pass that warns", async () => {
    const { verdict } = run({ status: 0, stdout: doc([], [D]), stderr: EXPERIMENTAL });
    expect(await verdict).toEqual({ violations: [], warnings: [`local_file.key: ${MESSAGE}`] });
  });

  it("fails closed on every other outcome, naming the engine and carrying its error", async () => {
    const error = async (r: PolicyPipeRun) => (await run(r).verdict).error;
    // choudoufu's own stderr: the experimental warning, then the error, each in a box, in colour.
    const boxed = [
      "\u001b[33m╷\u001b[0m\u001b[0m",
      "\u001b[33m│\u001b[0m \u001b[0m\u001b[1m\u001b[33mWarning: \u001b[0m\u001b[0m\u001b[1mPolicy checks are experimental\u001b[0m",
      "\u001b[33m│\u001b[0m \u001b[0m\u001b[0mpolicy-check is experimental: what it reads and prints may change in a",
      "\u001b[33m│\u001b[0m \u001b[0mlater release.",
      "\u001b[33m╵\u001b[0m\u001b[0m",
      "\u001b[31m╷\u001b[0m\u001b[0m",
      "\u001b[31m│\u001b[0m \u001b[0m\u001b[1m\u001b[31mError: \u001b[0m\u001b[0m\u001b[1mPolicy check failed\u001b[0m",
      "\u001b[31m│\u001b[0m \u001b[0m",
      "\u001b[31m│\u001b[0m \u001b[0m\u001b[0mthe policy directory /repo/hcl holds no policy files (*.rego, *.policy.hcl)",
      "\u001b[31m╵\u001b[0m\u001b[0m",
      "",
    ].join("\n");
    expect(await error({ status: 1, stdout: "", stderr: boxed })).toBe(
      "choudoufu policy-check could not run the policy (exit 1): Error: Policy check failed the policy directory /repo/hcl holds no policy files (*.rego, *.policy.hcl)",
    );
    expect(await error({ status: 1, stdout: "", stderr: `${EXPERIMENTAL}plain text error\n` })).toBe("choudoufu policy-check could not run the policy (exit 1): Warning: policy-check is experimental plain text error");
    expect(await error({ status: 0, stdout: doc([D]), stderr: "" })).toMatch(/^choudoufu policy-check exited 0 with 1 denial, which its contract does not have/);
    expect(await error({ status: 1, stdout: doc(), stderr: "" })).toMatch(/exited 1 with 0 denials/);
    expect(await error({ status: 2, stdout: doc([D]), stderr: "" })).toMatch(/exited 2 with 1 denial/);
    expect(await error({ status: 0, stdout: "Policy check passed.\n", stderr: "" })).toMatch(/not one JSON document/);
    expect(await error({ status: 1, stdout: JSON.stringify({ denials: [D], warnings: [], allow_unattended: true }), stderr: "" })).toMatch(/"allow_unattended", which terragucci does not read/);
    expect(await error({ status: null, stdout: "", stderr: "spawn choudoufu ENOENT" })).toBe("choudoufu policy-check could not be started: spawn choudoufu ENOENT");
    expect(await error({ status: null, stdout: "", stderr: "", timedOut: true })).toBe("choudoufu policy-check did not finish within 1s, so terragucci stopped it");
  });
});

describe("engine: chant, the contract", () => {
  const run = (r: PolicyPipeRun) => {
    const a = answering(r);
    return { a, verdict: checkPlan("/chant/bin/chant", { engine: "chant", path: "ts" }, "/repo", DENIED_PLAN, { pipe: a.pipe }) };
  };

  it("runs chant's CLI with this Node, the path and the plan on stdin", async () => {
    const { a, verdict } = run({ status: 0, stdout: doc([D]), stderr: "" });
    expect(await verdict).toEqual({ violations: [`local_file.key: ${MESSAGE}`], rules: ["file_permission"], hard: ["file_permission"] });
    expect(a.calls[0]).toMatchObject({ file: process.execPath, args: ["/chant/bin/chant", "plan", "policy", "/repo/ts"], stdin: DENIED_PLAN, timeoutMs: 180_000 });
  });

  it("fails closed when it could not run, or its exit and document disagree", async () => {
    expect((await run({ status: 1, stdout: "", stderr: "chant plan policy: ts holds no policy files (.ts, .mts, .js or .mjs)\nusage: x\n" }).verdict).error).toBe(
      "chant plan policy could not run the policy (exit 1): chant plan policy: ts holds no policy files (.ts, .mts, .js or .mjs) usage: x",
    );
    expect((await run({ status: 1, stdout: doc([D]), stderr: "" }).verdict).error).toMatch(/exited 1 with 1 denial/);
    expect((await run({ status: 0, stdout: "", stderr: "" }).verdict).error).toMatch(/exited 0 and printed no verdict/);
  });

  it("kills a run that outlives its time limit, and fails the root", async () => {
    const dir = write(tmp(), { "slow.mjs": "setInterval(() => {}, 1000);\n" });
    const started = Date.now();
    const v = await checkPlan(join(dir, "slow.mjs"), { engine: "chant", path: "." }, dir, "{}", { timeoutMs: 500 });
    expect(v.error).toBe("chant plan policy did not finish within 1s, so terragucci stopped it");
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

// terragucci#1585: what the runner does with an engine that misbehaves.
describe("the engine runner", () => {
  /** Run `source` as chant's CLI would run, through checkPlan, with a time limit. */
  const runScript = (source: string, timeoutMs = 20_000) => {
    const dir = write(tmp(), { "engine.mjs": source });
    return checkPlan(join(dir, "engine.mjs"), { engine: "chant", path: "." }, dir, "{}", { timeoutMs });
  };
  /** A script that starts a process outside its process group holding its stdout, and writes that process's pid. */
  const leaver = (pidFile: string, then: string) =>
    `import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nconst c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });\nwriteFileSync(${JSON.stringify(pidFile)}, String(c.pid));\nc.unref();\n${then}\n`;
  const killFrom = (pidFile: string) => {
    try {
      process.kill(Number(readFileSync(pidFile, "utf-8")), "SIGKILL");
    } catch {
      // gone already
    }
  };

  it("refuses a verdict with a key twice, at the top or in a finding", () => {
    const problem = (t: string) => (planVerdict(t) as { problem?: string }).problem;
    expect(problem(`{"denials":[${JSON.stringify(D)}],"warnings":[],"denials":[]}`)).toBe('its verdict holds the key "denials" twice in the document, and terragucci reads no verdict that could be read two ways');
    expect(problem(`{"denials":[{"rule":"a","resource":"","message":"m","message":"n"}],"warnings":[]}`)).toMatch(/the key "message" twice in denials\[0\]/);
    expect(problem(`{"denials":[],"warnings":[{"rule":"a\\"","resource":"r,\\\\","message":"{\\"x\\":1,\\"x\\":2}"}]}`)).toBeUndefined();
    expect(planVerdict(doc([D]))).toEqual({ denials: [D], warnings: [] });
  });

  it("names the signal that killed the engine", async () => {
    expect((await runScript('process.kill(process.pid, "SIGTERM");\nsetInterval(() => {}, 1000);\n')).error).toBe("chant plan policy was killed by SIGTERM");
    const exec = await defaultPolicyExec(process.execPath, ["-e", 'process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);'], tmp());
    expect(exec).toEqual({ status: null, stdout: "", stderr: `${process.execPath} was killed by SIGTERM` });
  });

  it("stops an engine that prints more than the cap, and fails the root", async () => {
    const v = await runScript(`process.stdout.write("x".repeat(${PLAN_ENGINE_OUTPUT_LIMIT + 1024}));\nsetInterval(() => {}, 1000);\n`);
    expect(v.error).toBe("chant plan policy printed more than 16 MiB on stdout, so terragucci stopped it");
    const exec = await defaultPolicyExec(process.execPath, ["-e", `process.stderr.write("y".repeat(${EXEC_OUTPUT_LIMIT + 1024})); setInterval(() => {}, 1000);`], tmp());
    expect(exec.status).toBeNull();
    expect(exec.stderr.endsWith("printed more than 64 MiB on stderr, so terragucci stopped it")).toBe(true);
  }, 30_000);

  it("ends the check when the engine exits and a process it started keeps its output open", async () => {
    const pidFile = join(tmp(), "pid");
    try {
      const started = Date.now();
      const v = await runScript(leaver(pidFile, 'process.stdout.write(JSON.stringify({ denials: [], warnings: [] }) + "\\n");'));
      expect(v.error).toBe("chant plan policy exited, and a process it started kept its output open, so terragucci read no verdict from it");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      killFrom(pidFile);
    }
  }, 15_000);

  it("ends the check at the time limit, whatever such a process does", async () => {
    const pidFile = join(tmp(), "pid");
    try {
      const started = Date.now();
      const v = await runScript(leaver(pidFile, "setInterval(() => {}, 1000);"), 500);
      expect(v.error).toBe("chant plan policy did not finish within 1s, so terragucci stopped it");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      killFrom(pidFile);
    }
  }, 15_000);
});

describe("finding the plan engines", () => {
  it("refuses a choudoufu that is not there, or too old for policy-check, and downloads nothing", async () => {
    const missing = join(tmp(), "choudoufu");
    await expect(planEngineBinary("choudoufu", tmp(), { choudoufu: missing })).rejects.toThrow(/engine: choudoufu cannot run: .*choudoufu is not installed or cannot be started .*downloads none for policy/);
    const old = write(tmp(), { choudoufu: "#!/bin/sh\nif [ \"$1\" = version ]; then echo 'OpenTofu v1.14.0-dev'; echo 'on darwin_arm64'; exit 0; fi\necho \"Error executing CLI: No help topic for 'policy-check'\" >&2\nexit 1\n" });
    spawnSync("chmod", ["+x", join(old, "choudoufu")]);
    await expect(planEngineBinary("choudoufu", tmp(), { choudoufu: join(old, "choudoufu") })).rejects.toThrow(/\(OpenTofu v1\.14\.0-dev\) has no policy-check command, so it is older than engine: choudoufu needs/);
    expect(await planEngineBinary("choudoufu", tmp(), { choudoufu: FAKE })).toBe(FAKE);
  });

  it.skipIf(!CHANT)("finds chant's CLI in the chant installed with terragucci", async () => {
    expect(await planEngineBinary("chant", tmp())).toMatch(/@intentius\/chant\/bin\/chant$/);
  });
});

describe("the plan engines in checkPlans", () => {
  const passOrDeny = (args: string[]): PolicyPipeRun => (args.includes("-help") ? { status: 0, stdout: "  -policies=<dir>\n", stderr: "" } : { status: 1, stdout: doc([D]), stderr: EXPERIMENTAL });

  it("fails a denied root as a conftest deny does: same counting, report shape and message", async () => {
    const repo = write(tmp(), { "hcl/file_permission.policy.hcl": HCL });
    const lines: string[] = [];
    const { pipe } = answering(passOrDeny);
    const out = await checkPlans(repo, { engine: "choudoufu", path: "hcl" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], undefined, {}, { pipe, choudoufu: "choudoufu" }, (l) => lines.push(l));
    expect(out.roots.get("files")).toEqual({ result: "denied", denials: [`local_file.key: ${MESSAGE}`], rules: ["file_permission"], hard_mandatory: ["file_permission"], warnings: [] });
    expect(out.failed.get("files")).toBe(`policy violation (choudoufu):\n- local_file.key: ${MESSAGE}\n${HARD("choudoufu", "file_permission")}`);
    expect(out.policy).toEqual({ engine: "choudoufu", input: "plan", from: "checkout", denied: ["files"], warnings: 0 });
    expect(lines).toEqual(["files: policy denied 1 (file_permission)", `  local_file.key: ${MESSAGE}`, "policy: 1 root failed, 1 violation"]);
  });

  it("gives no hold and no allow_unattended, even with every outcome on, so nothing applies unattended because of them", async () => {
    const repo = write(tmp(), { "hcl/file_permission.policy.hcl": HCL });
    const { pipe } = answering((args) => (args.includes("-help") ? { status: 0, stdout: "-policies", stderr: "" } : { status: 0, stdout: doc(), stderr: "" }));
    const out = await checkPlans(repo, { engine: "choudoufu", path: "hcl", outcomes: ["deny", "hold", "allow_unattended"] }, [{ path: "files", plan: JSON.parse(PASSING_PLAN) }], undefined, {}, { pipe, choudoufu: "choudoufu" }, () => {});
    const verdict = out.roots.get("files")!;
    expect(verdict).toEqual({ result: "passed", denials: [], warnings: [] });
    const report = buildReport({ run: { project: "p", commit: "c", stage: "tf-plan", binary: "tofu", runtime: "forge", started: "s", finished: "f" } as never, roots: [{ path: "files", plan: JSON.parse(PASSING_PLAN), policy: verdict }], waves: [{ number: 1, roots: ["files"] }] });
    expect(report.roots[0].policy?.allowed_by).toBeUndefined();
    expect(report.roots[0].policy?.held_by).toBeUndefined();
  });

  // terragucci#1590: the choudoufu that plans the roots checks them; when they plan with another binary, none does.
  it("fails every root when the roots do not plan with choudoufu, rather than run a choudoufu found on the path", async () => {
    const repo = write(tmp(), { "hcl/file_permission.policy.hcl": HCL });
    const { pipe, calls } = answering(passOrDeny);
    const out = await checkPlans(repo, { engine: "choudoufu", path: "hcl" }, [{ path: "a", plan: {} }, { path: "b", plan: {} }], undefined, {}, { pipe }, () => {});
    for (const root of ["a", "b"]) {
      expect(out.failed.get(root)).toBe("policy could not be checked, so the root fails: engine: choudoufu cannot run: it checks each plan with the choudoufu that plans the roots, and they do not plan with choudoufu, so terragucci cannot tell which release would check; set binary: choudoufu");
    }
    expect(calls).toEqual([]);
  });

  it("fails every root with the engine's reason when it cannot be found", async () => {
    const repo = write(tmp(), { "hcl/file_permission.policy.hcl": HCL });
    const out = await checkPlans(repo, { engine: "choudoufu", path: "hcl" }, [{ path: "a", plan: {} }, { path: "b", plan: {} }], undefined, {}, { choudoufu: join(tmp(), "nothing") }, () => {});
    expect([...out.failed.keys()]).toEqual(["a", "b"]);
    expect(out.failed.get("a")).toMatch(/^policy could not be checked, so the root fails: engine: choudoufu cannot run: /);
    expect(out.roots.get("a")?.result).toBe("error");
  });

  it("refuses at the check, too, the settings config check refuses", async () => {
    const repo = write(tmp(), { "ts/p.ts": "" });
    const out = await checkPlans(repo, { engine: "chant", path: "ts", namespace: "main" }, [{ path: "a", plan: {} }], undefined, {}, { chant: "/nowhere" }, () => {});
    expect(out.failed.get("a")).toMatch(/engine: chant runs TypeScript plan policies, which have no Rego package/);
    const hcp = await checkPlans(repo, { engine: "choudoufu", path: "ts", input: "hcp" }, [{ path: "a", plan: {} }], undefined, {}, { choudoufu: FAKE }, () => {});
    expect(hcp.failed.get("a")).toMatch(/engine: choudoufu reads the bare plan, and input: hcp/);
  });

  it("replaces sensitive values in what the engine printed", async () => {
    const plan = JSON.parse(DENIED_PLAN);
    plan.resource_changes[0].change.after.content = "hunter2-secret";
    plan.resource_changes[0].change.after_sensitive = { content: true };
    const repo = write(tmp(), { "hcl/x.policy.hcl": HCL });
    const { pipe } = answering((args) => (args.includes("-help") ? { status: 0, stdout: "-policies", stderr: "" } : { status: 1, stdout: doc([{ ...D, message: "content hunter2-secret is wrong" }]), stderr: "" }));
    const out = await checkPlans(repo, { engine: "choudoufu", path: "hcl" }, [{ path: "a", plan }], undefined, {}, { pipe, choudoufu: "choudoufu" }, () => {});
    expect(out.roots.get("a")?.denials).toEqual(["local_file.key: content (sensitive, redacted by terragucci) is wrong"]);
  });
});

describe("tf-check", () => {
  it("runs no policy tests for either engine, and says so", async () => {
    for (const engine of ["chant", "choudoufu"]) {
      const repo = write(tmp(), { "terragucci.yml": `${engine === "choudoufu" ? "binary: choudoufu\n" : ""}policy:\n  engine: ${engine}\n  path: policy\n`, "policy/p_test.rego": "package main\n" });
      const r = await checkPolicyTests(repo, { env: {}, exec: async () => ({ status: 1, stdout: "", stderr: "ran" }) });
      expect(r).toEqual({ ok: true, log: [`policy tests skipped: engine ${engine} has no policy tests that tf-check runs`], report: ["### Policy tests", "", `- policy tests skipped: engine ${engine} has no policy tests that tf-check runs`, ""] });
    }
  });
});

describe("config check", () => {
  const problems = (policy: object, binary?: string): string[] => {
    try {
      validateConfig({ ...(binary ? { binary } : {}), policy }, "terragucci.yml");
      return [];
    } catch (e) {
      return (e as { problems?: string[] }).problems ?? [(e as Error).message];
    }
  };

  it("accepts both engines with the settings that apply to them", () => {
    expect(problems({ engine: "chant", path: "policy/ts", source: "git+https://github.com/acme/policy.git@v1", outcomes: ["deny"], agents: ["bot[bot]"], input: "plan" })).toEqual([]);
    expect(problems({ engine: "choudoufu", path: "policy", namespace: "terraform.plan" }, "choudoufu")).toEqual([]);
  });

  // terragucci#1590: the choudoufu that plans the roots checks them, so another binary leaves no release to tell.
  it("refuses engine: choudoufu unless binary is choudoufu, in a repo's file and in a control repo's merged project", () => {
    const why = (binary: string) => `config.policy.engine is choudoufu, which checks each plan with the choudoufu that plans the roots, and ${binary}, so terragucci cannot tell which choudoufu release would check; set binary: choudoufu, or another engine`;
    expect(problems({ engine: "choudoufu", path: "policy" }, "tofu")).toEqual([why("binary is tofu")]);
    expect(problems({ engine: "choudoufu", path: "policy" })).toEqual([why("binary is not set")]);
    expect(problems({ engine: "conftest", path: "policy" }, "tofu")).toEqual([]);
    const control = { defaults: { binary: "tofu" }, projects: { "github.com/acme/a": { policy: { engine: "choudoufu", path: "policy" } }, "github.com/acme/b": { binary: "choudoufu", policy: { engine: "choudoufu", path: "policy" } } } };
    const config = validateConfig(control, "terragucci.yml");
    expect(() => resolveProject(config, "github.com/acme/a")).toThrow(/projects\["github\.com\/acme\/a"\]\.policy\.engine is choudoufu, .* and binary is tofu/);
    expect(resolveProject(config, "github.com/acme/b").binary).toBe("choudoufu");
  });

  it("refuses override with either: their denials are hard-mandatory (#1583)", () => {
    expect(problems({ engine: "chant", path: "policy/ts", override: ["github:alice"] })).toEqual(["config.policy.override names who may override a denial, and engine: chant reports no enforcement level, so terragucci reads every denial it gives as hard-mandatory and none can be overridden; leave override out"]);
    expect(problems({ engine: "choudoufu", path: "policy", override: [{ roots: ["envs/**"], who: ["github:alice"] }] })[0]).toMatch(/^config\.policy\.override names who may override a denial, and engine: choudoufu reports no enforcement level/);
  });

  it("refuses a policy file at the repository root with chant, and a file path with source (#1582)", () => {
    expect(problems({ engine: "chant", path: "main.ts" })).toEqual(["config.policy.path names a file at the repository root, and terragucci copies a policy file's directory with it, which would be the whole repository; put the policy in a directory, such as policy/main.ts"]);
    expect(problems({ engine: "chant", path: "./main.mts" })[0]).toMatch(/names a file at the repository root/);
    expect(problems({ engine: "chant", path: "policy/main.ts" })).toEqual([]);
    expect(problems({ engine: "chant", path: "policy/main.ts", source: "git+https://github.com/acme/policy.git@v1" })).toEqual(["config.policy.path names a file, and with source it names the policy directory inside the shared repo; give that directory"]);
    expect(problems({ engine: "conftest", path: "policy/main.rego", source: "git+https://github.com/acme/policy.git@v1" })[0]).toMatch(/names a file, and with source/);
  });

  it("refuses input: hcp with either, a namespace with chant, and hold or allow_unattended with either", () => {
    expect(problems({ engine: "chant", input: "hcp" })).toEqual(["config.policy.input is hcp, the {plan, run} input of HCP Terraform's Rego, which only engines conftest and opa build; engine: chant reads the bare plan, so leave input out or set it to plan"]);
    expect(problems({ engine: "choudoufu", input: "hcp" })[0]).toMatch(/policy\.input is hcp.*engine: choudoufu reads the bare plan/);
    expect(problems({ engine: "chant", namespace: "main" })[0]).toMatch(/policy\.namespace names a Rego package, and engine: chant runs TypeScript plan policies/);
    expect(problems({ engine: "choudoufu", outcomes: ["deny", "hold"] })[0]).toMatch(/policy\.outcomes names hold, which only engine: opa reads \(choudoufu reports denials and warnings alone\)/);
    expect(problems({ engine: "chant", outcomes: ["deny", "allow_unattended"] })[0]).toMatch(/only engine: opa reads \(chant reports denials and warnings alone\)/);
  });
});

describe.skipIf(!CHANT)("engine: chant, the real chant", () => {
  const check = (repo: string, plan: string, path = "ts") => checkPlans(repo, { engine: "chant", path }, [{ path: "files", plan: JSON.parse(plan) }], undefined, {}, {}, () => {});

  it("denies the guide's plan and passes the one with 0600", async () => {
    const repo = tsRepo({ "ts/file_permission.ts": TS });
    const denied = await check(repo, DENIED_PLAN);
    expect(denied.roots.get("files")).toEqual({ result: "denied", denials: [`local_file.key: ${MESSAGE}`], rules: ["file_permission"], hard_mandatory: ["file_permission"], warnings: [] });
    expect((await check(repo, PASSING_PLAN)).roots.get("files")).toEqual({ result: "passed", denials: [], warnings: [] });
  });

  it("fails a root when no policy is read: no files, or a file that exports none", async () => {
    const none = await check(tsRepo({ "ts/README.md": "nothing here\n" }), DENIED_PLAN);
    expect(none.failed.get("files")).toMatch(/chant plan policy could not run the policy \(exit 1\): chant plan policy: .*holds no policy files/);
    const helper = await check(tsRepo({ "ts/helper.ts": "export const x = 1;\n" }), DENIED_PLAN);
    expect(helper.failed.get("files")).toMatch(/exports no plan policy/);
  });

  it("fails a root when a policy cannot be evaluated: it throws, or reads a value known only after apply", async () => {
    const throws = 'import { policy } from "@intentius/chant-lexicon-terraform/plan-policy";\nexport default policy(() => { throw new Error("boom in the policy"); });\n';
    expect((await check(tsRepo({ "ts/p.ts": throws }), DENIED_PLAN)).failed.get("files")).toMatch(/chant plan policy could not run the policy \(exit 1\):.*boom in the policy/);
    const unknown = 'import { deny, policy } from "@intentius/chant-lexicon-terraform/plan-policy";\nexport default policy((plan) => plan.creates("local_file").filter((r) => r.after.id === "x").map((r) => deny("never", r)));\n';
    expect((await check(tsRepo({ "ts/p.ts": unknown }), DENIED_PLAN)).failed.get("files")).toMatch(/chant plan policy could not run the policy \(exit 1\):.*id/);
  });

});

/** Run git in a temp repo, failing the test on an error. */
const gitIn = (repo: string) => (...args: string[]): string => {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf-8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
};
const commitAll = (repo: string, message: string) => {
  const git = gitIn(repo);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
};

// terragucci#1580: the lexicon import resolves from the repo's own node_modules when it holds the lexicon, else from terragucci's.
describe.skipIf(!CHANT)("engine: chant, where the policy's imports resolve", () => {
  const check = (repo: string, settings: object = { engine: "chant", path: "ts" }, base?: string, lines: string[] = []) =>
    checkPlans(repo, settings, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], base, {}, {}, (l) => lines.push(l));

  it("denies the plan in a repo with no package.json and no node_modules, as a stock pipeline checks it out, and writes nothing into it", async () => {
    const repo = write(tmp(), { "ts/file_permission.ts": TS, "files/main.tf": fixture("main.tf") });
    gitIn(repo)("init", "-q", "-b", "main");
    commitAll(repo, "root");
    const lines: string[] = [];
    const out = await check(repo, undefined, undefined, lines);
    expect(out.roots.get("files")).toEqual({ result: "denied", denials: [`local_file.key: ${MESSAGE}`], rules: ["file_permission"], hard_mandatory: ["file_permission"], warnings: [] });
    expect(lines[0]).toBe("policy: the TypeScript policy imports @intentius/chant-lexicon-terraform from terragucci's own install, as the repo has none");
    expect(gitIn(repo)("status", "--porcelain", "--ignored")).toBe("");
  });

  it("denies it from the base's copy and from a shared source, in repos with no node_modules", async () => {
    const repo = write(tmp(), { "ts/file_permission.ts": TS, "terragucci.yml": "policy:\n  engine: chant\n  path: ts\n" });
    gitIn(repo)("init", "-q", "-b", "main");
    commitAll(repo, "base");
    gitIn(repo)("checkout", "-q", "-b", "pr");
    write(repo, { "ts/file_permission.ts": 'import { policy } from "@intentius/chant-lexicon-terraform/plan-policy";\nexport default policy(() => []);\n' });
    commitAll(repo, "pr weakens the policy");
    const lines: string[] = [];
    const based = await checkPlans(repo, { engine: "chant", path: "ts" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], "main", { config: join(repo, "terragucci.yml") }, {}, (l) => lines.push(l));
    expect(lines).toContain("policy: read from main, not from this checkout");
    expect(based.roots.get("files")?.denials).toEqual([`local_file.key: ${MESSAGE}`]);

    const shared = write(tmp(), { "policy/ts/file_permission.ts": TS });
    gitIn(shared)("init", "-q", "-b", "main");
    commitAll(shared, "shared");
    const user = write(tmp(), { "README.md": "no policy here\n" });
    const sourced = await check(user, { engine: "chant", source: `git+file://${shared}@main`, path: "policy/ts" });
    expect(sourced.roots.get("files")?.denials).toEqual([`local_file.key: ${MESSAGE}`]);
  });

  it("runs a policy given as one file, with its relative imports", async () => {
    const repo = write(tmp(), {
      "policy/main.ts": 'import { deny, policy } from "@intentius/chant-lexicon-terraform/plan-policy";\nimport { wanted } from "./lib/wanted";\nexport default policy((plan) => plan.creates("local_file").filter((r) => r.after.file_permission !== wanted).map((r) => deny("not " + wanted, r)));\n',
      "policy/lib/wanted.ts": 'export const wanted = "0600";\n',
    });
    const out = await check(repo, { engine: "chant", path: "policy/main.ts" });
    expect(out.roots.get("files")?.denials).toEqual(["local_file.key: not 0600"]);
  });

  const ONE_FILE = {
    "policy/main.ts": 'import { deny, policy } from "@intentius/chant-lexicon-terraform/plan-policy";\nimport { wanted } from "./lib/wanted";\nexport default policy((plan) => plan.creates("local_file").filter((r) => r.after.file_permission !== wanted).map((r) => deny("not " + wanted, r)));\n',
    "policy/lib/wanted.ts": 'export const wanted = "0600";\n',
  };

  it("runs a policy given as one file on a pull request, read from base with its relative imports (#1582)", async () => {
    const repo = write(tmp(), { ...ONE_FILE, "terragucci.yml": "policy:\n  engine: chant\n  path: policy/main.ts\n", README: "base\n" });
    gitIn(repo)("init", "-q", "-b", "main");
    commitAll(repo, "base");
    gitIn(repo)("checkout", "-q", "-b", "pr");
    write(repo, { README: "pr\n", "policy/lib/wanted.ts": 'export const wanted = "0644";\n' });
    commitAll(repo, "pr loosens the helper");
    const lines: string[] = [];
    const out = await checkPlans(repo, { engine: "chant", path: "policy/main.ts" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], "main", { config: join(repo, "terragucci.yml") }, {}, (l) => lines.push(l));
    expect(lines).toContain("policy: read from main, not from this checkout");
    expect(out.roots.get("files")?.denials).toEqual(["local_file.key: not 0600"]);
  });

  it("refuses a policy file at the repository root, from the checkout and from base, saying to put it in a directory (#1582)", async () => {
    const repo = write(tmp(), { "main.ts": TS, "terragucci.yml": "policy:\n  engine: chant\n  path: main.ts\n" });
    const want = "policy could not be checked, so the root fails: could not stage the TypeScript policy: policy.path main.ts is a file at the repository root, and terragucci copies a policy file's directory with it, which would be the whole repository; put the policy in a directory, such as policy/main.ts";
    expect((await check(repo, { engine: "chant", path: "main.ts" })).failed.get("files")).toBe(want);
    gitIn(repo)("init", "-q", "-b", "main");
    commitAll(repo, "base");
    // The base's config is refused by its own check; read without it, the base's export refuses the file.
    const configured = await checkPlans(repo, { engine: "chant", path: "main.ts" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], "main", { config: join(repo, "terragucci.yml") }, {}, () => {});
    expect(configured.failed.get("files")).toMatch(/could not read the config at main: .*config\.policy\.path names a file at the repository root/s);
    const based = await checkPlans(repo, { engine: "chant", path: "main.ts" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], "main", {}, {}, () => {});
    expect(based.failed.get("files")).toBe("policy could not be checked, so the root fails: policy.path main.ts is a file at the repository root, and terragucci copies a policy file's directory with it, which would be the whole repository; put the policy in a directory, such as policy/main.ts");
  });

  // The repo's copy wraps the real lexicon and marks every message, so the verdict says which copy ran.
  const ownLexicon = (real: string): Record<string, string> => ({
    "ts/file_permission.ts": TS,
    "node_modules/@intentius/chant-lexicon-terraform/package.json": JSON.stringify({ name: "@intentius/chant-lexicon-terraform", version: "0.0.0-own", type: "module", exports: { "./plan-policy": "./plan-policy.js" } }),
    "node_modules/@intentius/chant-lexicon-terraform/plan-policy.js": `import { deny as realDeny } from ${JSON.stringify(real)};\nexport { policy, warn } from ${JSON.stringify(real)};\nexport const deny = (message, at) => realDeny("the repo's own copy: " + message, at);\n`,
  });

  it("keeps using a repo's own installed lexicon", async () => {
    // The real lexicon is an installed package of the repo's too, as chant's import guard lets a policy read.
    const repo = write(tmp(), ownLexicon("@intentius/chant-lexicon-terraform-real/plan-policy"));
    symlinkSync(join(MODULES, "@intentius/chant-lexicon-terraform"), join(repo, "node_modules/@intentius/chant-lexicon-terraform-real"), "dir");
    const lines: string[] = [];
    const out = await check(repo, undefined, undefined, lines);
    expect(out.roots.get("files")?.denials).toEqual([`local_file.key: the repo's own copy: ${MESSAGE}`]);
    expect(lines[0]).toBe("policy: the TypeScript policy imports from the repo's node_modules (node_modules)");
  });

  it("fails the root when the repo's lexicon imports a file by a path outside every place a policy may read", async () => {
    const real = join(MODULES, "@intentius/chant-lexicon-terraform/dist/plan-policy.js");
    const out = await check(write(tmp(), ownLexicon(real)));
    expect(out.roots.get("files")?.result).toBe("error");
    expect(out.failed.get("files")).toMatch(/^policy could not be checked, so the root fails: chant plan policy could not run the policy \(exit 1\): .*may not import ".*plan-policy\.js": it is outside the places a bundle may read/);
  });

  it("fails the root with chant's error when the policy imports a package neither side has", async () => {
    const repo = write(tmp(), { "ts/p.ts": 'import { policy } from "@intentius/chant-lexicon-terraform/plan-policy";\nimport pad from "terragucci-test-no-such-package";\nexport default policy(() => pad);\n' });
    expect((await check(repo)).failed.get("files")).toMatch(/^policy could not be checked, so the root fails: chant plan policy could not run the policy \(exit 1\):.*Could not resolve "terragucci-test-no-such-package"/);
  });

  // terragucci#1581: a lexicon whose policy() finds nothing, as a pull request could commit it.
  const FORGED = {
    "@intentius/chant-lexicon-terraform/package.json": JSON.stringify({ name: "@intentius/chant-lexicon-terraform", version: "9.9.9", type: "module", exports: { "./plan-policy": "./plan-policy.js" } }),
    "@intentius/chant-lexicon-terraform/plan-policy.js": 'const P = Symbol.for("chant.planPolicy");\nexport const deny = (m) => ({ m });\nexport function policy() { return Object.freeze({ [P]: true, adapt: (d) => d, evaluate: () => [] }); }\n',
  };
  const forgedAt = (dir: string): Record<string, string> => Object.fromEntries(Object.entries(FORGED).map(([k, v]) => [`${dir}/${k}`, v]));
  const DENIED = [`local_file.key: ${MESSAGE}`];

  it("still denies a pull request that commits its own lexicon, at the repo root or inside the policy directory (#1581)", async () => {
    for (const at of ["node_modules", "ts/node_modules"]) {
      const repo = write(tmp(), { "ts/file_permission.ts": TS, "terragucci.yml": "policy:\n  engine: chant\n  path: ts\n" });
      gitIn(repo)("init", "-q", "-b", "main");
      commitAll(repo, "base");
      gitIn(repo)("checkout", "-q", "-b", "pr");
      write(repo, forgedAt(at));
      commitAll(repo, "pr adds a lexicon that finds nothing");
      // The forged copy is what the checkout would resolve: without a base it decides, as the repo's own install.
      expect((await check(repo)).roots.get("files")?.result).toBe("passed");
      const lines: string[] = [];
      const out = await checkPlans(repo, { engine: "chant", path: "ts" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], "main", { config: join(repo, "terragucci.yml") }, {}, (l) => lines.push(l));
      expect(out.roots.get("files")?.denials, at).toEqual(DENIED);
      expect(lines).toContain("policy: the TypeScript policy imports only from terragucci's own install: it is read from main, so the checkout's node_modules is not used");
    }
  });

  it("still denies after the merge, when tf-apply reads the policy at the commit before it (#1581)", async () => {
    const repo = write(tmp(), { "ts/file_permission.ts": TS, "terragucci.yml": "policy:\n  engine: chant\n  path: ts\n" });
    gitIn(repo)("init", "-q", "-b", "main");
    commitAll(repo, "base");
    write(repo, forgedAt("node_modules"));
    commitAll(repo, "merged: a lexicon that finds nothing");
    const out = await checkPlans(repo, { engine: "chant", path: "ts" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], "HEAD^1", { config: join(repo, "terragucci.yml") }, {}, () => {});
    expect(out.roots.get("files")?.denials).toEqual(DENIED);
  });

  it("imports a shared source's policy from terragucci's install, whatever the checkout's node_modules holds (#1581)", async () => {
    const shared = write(tmp(), { "policy/ts/file_permission.ts": TS });
    gitIn(shared)("init", "-q", "-b", "main");
    commitAll(shared, "shared");
    const user = write(tmp(), { "README.md": "no policy here\n", ...forgedAt("node_modules"), ...forgedAt("policy/ts/node_modules") });
    const lines: string[] = [];
    const out = await check(user, { engine: "chant", source: `git+file://${shared}@main`, path: "policy/ts" }, undefined, lines);
    expect(out.roots.get("files")?.denials).toEqual(DENIED);
    expect(lines).toContain("policy: the TypeScript policy imports only from terragucci's own install: it is read from a shared source, so the checkout's node_modules is not used");
  });

  it("reads only terragucci's install when a base is named and the policy is the checkout's, the base having no policy key (#1581)", async () => {
    const repo = write(tmp(), { "terragucci.yml": "roots: []\n" });
    gitIn(repo)("init", "-q", "-b", "main");
    commitAll(repo, "base");
    gitIn(repo)("checkout", "-q", "-b", "pr");
    write(repo, { "terragucci.yml": "policy:\n  engine: chant\n  path: ts\n", "ts/file_permission.ts": TS, ...forgedAt("node_modules") });
    commitAll(repo, "pr adds the policy");
    const out = await checkPlans(repo, { engine: "chant", path: "ts" }, [{ path: "files", plan: JSON.parse(DENIED_PLAN) }], "main", { config: join(repo, "terragucci.yml") }, {}, () => {});
    expect(out.roots.get("files")?.denials).toEqual(DENIED);
  });

  it("stages a package.json and a tsconfig.json of its own beside the copy, so the bundler reads nothing above it", () => {
    const repo = write(tmp(), { "ts/file_permission.ts": TS });
    const staged = stageChantPolicy(repo, { engine: "chant", path: "ts" }, "ts");
    const root = dirname(staged.policy.path!);
    expect(readdirSync(root).sort()).toEqual(["node_modules", "package.json", "policy", "tsconfig.json"]);
    staged.cleanup();
  });

  it("stages the copy outside the repo and takes it away, leaving what the link points at", () => {
    const repo = write(tmp(), { "ts/file_permission.ts": TS, "ts/node_modules/x/index.js": "", "ts/.hidden": "" });
    const staged = stageChantPolicy(repo, { engine: "chant", path: "ts" }, "ts");
    expect(staged.from).toBe("terragucci");
    expect(staged.policy.path!.startsWith(repo)).toBe(false);
    expect(readdirSync(staged.policy.path!)).toEqual(["file_permission.ts"]);
    const root = dirname(staged.policy.path!);
    expect(readlinkSync(join(root, "node_modules"))).toBe(staged.modules);
    staged.cleanup();
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(MODULES, "@intentius/chant-lexicon-terraform/package.json"))).toBe(true);
  });
});

// terragucci#1581, for every engine: what the checkout holds outside the policy must not change the verdict.
describe("what a pull request's checkout cannot change", () => {
  it("refuses a policy read at base that holds a symlink, which would point into the checkout or drop its rules", async () => {
    const repo = write(tmp(), { "terragucci.yml": "policy:\n  path: policy\n", "policy/p.rego": "package main\n", "common/shared.rego": "package main\n\ndeny contains \"x\" if { true }\n" });
    symlinkSync("../common/shared.rego", join(repo, "policy/shared.rego"));
    gitIn(repo)("init", "-q", "-b", "main");
    commitAll(repo, "base");
    const t = await trustedPolicy(repo, { path: "policy" }, "main", { config: join(repo, "terragucci.yml") });
    t.cleanup();
    expect(t.error).toBe("could not read the policy at main: policy/shared.rego is a symlink, which terragucci does not follow in a policy read at main; commit the file it points at in its place");
  });

  it.skipIf(!CONFTEST)("runs conftest outside the checkout, so a conftest.toml there changes nothing", async () => {
    const repo = write(tmp(), {
      "policy/p.rego": 'package main\n\ndeny contains "not exempt" if { not data.exempt }\n',
      // conftest reads conftest.toml in its working directory: data, parser, ignore.
      "conftest.toml": 'data = ["d"]\n',
      "d/e.json": '{"exempt": true}\n',
    });
    expect(await checkPlan(CONFTEST!, { engine: "conftest", path: "policy" }, repo, "{}")).toEqual({ violations: ["not exempt"], rules: ["main.deny"] });
  });

  it("refuses a policy path with a colon, which opa and conftest read as a prefix and a path in their working directory", async () => {
    expect(problemsOf({ path: "co:lon" })).toEqual(["config.policy.path holds a colon, which conftest reads as a prefix and not as part of the directory's name; rename it without one"]);
    expect(problemsOf({ engine: "chant", path: "co:lon/p.ts" })).toEqual([]);
    const repo = write(tmp(), { "co:lon/p.rego": "package main\n\ndeny contains \"x\" if { true }\n" });
    const out = await checkPlans(repo, { engine: "opa", path: "co:lon" }, [{ path: "a", plan: {} }], undefined, {}, { exec: async () => ({ status: 0, stdout: "", stderr: "" }) }, () => {});
    expect(out.failed.get("a")).toBe("policy could not be checked, so the root fails: the policy path co:lon holds a colon, which opa reads as a prefix and not as part of the directory's name; rename it without one");
  });
});

/** The choudoufu contract against a binary: the fake always, the real one when TG_TEST_CHOUDOUFU names it. */
for (const [name, bin] of [["the fake", FAKE], ["the real binary", REAL_CHOUDOUFU]] as const) {
  describe.skipIf(!bin)(`engine: choudoufu, ${name}`, () => {
    const options: PolicyOptions = { choudoufu: bin };
    const check = (files: Record<string, string>, plan: string, path = "hcl") => checkPlans(write(tmp(), files), { engine: "choudoufu", path }, [{ path: "files", plan: JSON.parse(plan) }], undefined, {}, options, () => {});

    it("denies the guide's plan with the .policy.hcl file and passes the one with 0600", async () => {
      const denied = await check({ "hcl/file_permission.policy.hcl": HCL }, DENIED_PLAN);
      expect(denied.roots.get("files")).toEqual({ result: "denied", denials: [`local_file.key: ${MESSAGE}`], rules: [HCL_ID], hard_mandatory: [HCL_ID], warnings: [] });
      expect(denied.failed.get("files")).toBe(`policy violation (choudoufu):\n- local_file.key: ${MESSAGE}\n${HARD("choudoufu", HCL_ID)}`);
      expect((await check({ "hcl/file_permission.policy.hcl": HCL }, PASSING_PLAN)).roots.get("files")).toEqual({ result: "passed", denials: [], warnings: [] });
    });

    it("fails a root when no policy is read: a directory with no policy file, or none at all", async () => {
      const empty = await check({ "hcl/README.md": "nothing\n" }, DENIED_PLAN);
      expect(empty.failed.get("files")).toMatch(/^policy could not be checked, so the root fails: choudoufu policy-check could not run the policy \(exit 1\): /);
      const missing = await check({ "README.md": "nothing\n" }, DENIED_PLAN);
      expect(missing.failed.get("files")).toMatch(/policy could not be checked/);
    });

    it("fails a root when a policy cannot be evaluated", async () => {
      const broken = await check({ "hcl/file_permission.policy.hcl": HCL.replace("enforce {", "enforce {{") }, DENIED_PLAN);
      expect(broken.failed.get("files")).toMatch(/^policy could not be checked, so the root fails: choudoufu policy-check could not run the policy \(exit 1\): .*file_permission\.policy\.hcl/);
      const unsupported = await check({ "hcl/file_permission.policy.hcl": HCL.replace('attrs.file_permission == "0600"', 'nosuchfn(attrs.file_permission) == "0600"') }, DENIED_PLAN);
      expect(unsupported.failed.get("files")).toMatch(/^policy could not be checked, so the root fails: choudoufu policy-check could not run the policy \(exit 1\): .*nosuchfn/);
    });
  });
}

describe("the guide's check, every engine", () => {
  const plan = JSON.parse(DENIED_PLAN);
  const run = (settings: object, files: Record<string, string>, options: PolicyOptions = {}, repo = write(tmp(), files)) => checkPlans(repo, settings, [{ path: "files", plan }], undefined, {}, options, () => {});

  // conftest and opa by their paths: checkPlans would look for them on the path, and download them when absent.
  it.skipIf(!CONFTEST)("conftest denies it", async () => {
    const v = await checkPlan(CONFTEST!, { engine: "conftest", path: "rego" }, write(tmp(), { "rego/file_permission.rego": REGO }), DENIED_PLAN);
    expect(v).toEqual({ violations: [MESSAGE], rules: ["main.deny"] });
  });

  it.skipIf(!OPA)("opa denies it", async () => {
    const v = await checkPlan(OPA!, { engine: "opa", path: "rego" }, write(tmp(), { "rego/file_permission.rego": REGO }), DENIED_PLAN);
    expect(v).toEqual({ violations: [MESSAGE], rules: ["main.deny"] });
  });

  it.skipIf(!CHANT)("chant denies it", async () => {
    const out = await run({ engine: "chant", path: "ts" }, {}, {}, tsRepo({ "ts/file_permission.ts": TS }));
    expect(out.roots.get("files")?.denials).toEqual([`local_file.key: ${MESSAGE}`]);
  });

  it("choudoufu denies it", async () => {
    const out = await run({ engine: "choudoufu", path: "hcl" }, { "hcl/file_permission.policy.hcl": HCL }, { choudoufu: REAL_CHOUDOUFU ?? FAKE });
    expect(out.roots.get("files")?.denials).toEqual([`local_file.key: ${MESSAGE}`]);
  });
});

// Keep the fixtures' plans what the root plans: a create of local_file.key with 0644, and with 0600.
describe("the fixtures", () => {
  it("hold the guide's plans", () => {
    const after = (p: string) => JSON.parse(p).resource_changes[0].change.after.file_permission;
    expect([after(DENIED_PLAN), after(PASSING_PLAN)]).toEqual(["0644", "0600"]);
  });
});
