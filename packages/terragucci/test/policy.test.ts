// The opt-in `policy:` key: conftest or OPA over each root's plan JSON, with a
// fake engine so no binary is needed.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { policySourceOf, validateConfig } from "../src/config";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkPlan, checkPlans, fetchPolicySource, governingPolicy, shownUrl, hcpPolicySet, namespaceProblem, trustedPolicy, conftestFindings, conftestViolations, describeVerdict, engineBinary, hcpRun, opaFindings, opaViolations, policyInput, redactVerdict, resolvePolicySettings, sensitiveTexts, type PolicyExec } from "../src/report/policy";
import { REDACTED } from "../src/report/schema";
import { buildReport } from "../src/report/build";
import { renderNote } from "../src/report/views";
import { plan, rc, RUN } from "./report-fixtures";
import { planOverrides, runStage } from "../src/report/stage";
import { renderHtml } from "../src/report/html";
import { OVERRIDE_LEDGER, OVERRIDE_OP, overrideDigest } from "../src/override";
import { terraformChangeSetPart } from "@intentius/chant-lexicon-terraform/change-set";
import { git, tmp, write } from "./helpers";

const deny = (...msgs: string[]) => JSON.stringify([{ filename: "plan.json", namespace: "main", successes: 1, failures: msgs.map((msg) => ({ msg })), warnings: [{ msg: "advice only" }] }]);

describe("policy output", () => {
  it("counts conftest failures and not warnings", () => {
    expect(conftestViolations(deny("no public buckets", "tag everything"))).toEqual(["no public buckets", "tag everything"]);
    expect(conftestViolations(deny())).toEqual([]);
    expect(conftestViolations("not json")).toBeUndefined();
  });

  it("reads conftest warnings apart from its failures", () => {
    expect(conftestFindings(deny("no public buckets"))).toEqual({ violations: ["no public buckets"], warnings: ["advice only"], rules: ["main.deny"] });
  });

  it("names each denial's rule: the query conftest ran, or the namespace an older conftest gives; the package and rule in opa", () => {
    const out = JSON.stringify([{ namespace: "aws", failures: [{ msg: "a", metadata: { query: "data.aws.deny_public_bucket" } }, { msg: "b" }], warnings: [] }]);
    expect(conftestFindings(out)?.rules).toEqual(["aws.deny_public_bucket", "aws.deny"]);
    const pkg = { deny_public: ["x"], violation: ["y"], warn: ["z"], tags: { deny: ["t"] } };
    expect(opaFindings(JSON.stringify({ result: [{ expressions: [{ value: pkg }] }] }), "terraform.policies")?.rules).toEqual(["terraform.policies.deny_public", "terraform.policies.tags.deny", "terraform.policies.violation"]);
  });

  it("reads the deny set from opa eval", () => {
    expect(opaViolations(JSON.stringify({ result: [{ expressions: [{ value: ["a", "b"] }] }] }))).toEqual(["a", "b"]);
    expect(opaViolations("{}")).toEqual([]);
    expect(opaViolations(JSON.stringify({ result: [{ expressions: [{ value: "x" }] }] }))).toBeUndefined();
    expect(opaViolations(JSON.stringify({ errors: [{ message: "rego_parse_error" }] }))).toBeUndefined();
  });

  it("counts deny, violation and deny_* from an opa package as conftest does, and reads warn apart", () => {
    const pkg = {
      deny: ["d"],
      violation: [{ msg: "v", details: {} }],
      deny_public: ["dp"],
      violation_tags: ["vt"],
      warn: ["w"],
      warn_cost: ["wc"],
      denylist: ["not a rule that counts"],
      allowed: true,
      sub: { deny: ["a child package"] },
    };
    const out = JSON.stringify({ result: [{ expressions: [{ value: pkg }] }] });
    const found = opaFindings(out)!;
    // chant reads the package and the packages one level under it, so a child package's deny counts too.
    expect(found.violations.sort()).toEqual(["a child package", "d", "dp", "v", "vt"]);
    expect(found.warnings.sort()).toEqual(["w", "wc"]);
    expect(opaFindings(JSON.stringify({ result: [{ expressions: [{ value: { deny: true } }] }] }))!.violations).toEqual(["deny"]);
  });
});

describe("policy input", () => {
  it("passes the bare plan by default, and {plan, run} with input: hcp", () => {
    expect(policyInput({}, '{"resource_changes":[]}')).toBe('{"resource_changes":[]}');
    const wrapped = JSON.parse(policyInput({ input: "hcp" }, '{"resource_changes":[]}', { root: "envs/dev/app", stage: "tf-plan", project: "github.com/acme/infra", commit: "abc", pullRequest: "7" }));
    expect(wrapped.plan).toEqual({ resource_changes: [] });
    expect(wrapped.run.workspace.name).toBe("envs/dev/app");
    expect(wrapped.run.workspace.working_directory).toBe("envs/dev/app");
    expect(wrapped.run.organization.name).toBe("acme");
    expect(wrapped.run.project.name).toBe("infra");
    expect(wrapped.run.commit_sha).toBe("abc");
    expect(wrapped.run.speculative).toBe(true);
    expect(wrapped.run.message).toBe("pull request 7");
  });

  it("marks a tf-apply run as not speculative", () => {
    expect(hcpRun({ root: "a", stage: "tf-apply" }).speculative).toBe(false);
  });
});

describe("checkPlan", () => {
  const policy = { engine: "conftest" as const, path: "policy" };
  it("passes a plan the policy allows and names what it denies", async () => {
    const repo = tmp();
    const exec: PolicyExec = async () => ({ status: 1, stdout: deny("no public buckets"), stderr: "" });
    expect(await checkPlan("conftest", policy, repo, "{}", { exec })).toEqual({ violations: ["no public buckets"], rules: ["main.deny"], warnings: ["advice only"] });
    const ok: PolicyExec = async () => ({ status: 0, stdout: deny(), stderr: "" });
    expect(await checkPlan("conftest", policy, repo, "{}", { exec: ok })).toEqual({ violations: [], warnings: ["advice only"] });
  });

  it("fails closed when the engine gives no verdict or cannot run", async () => {
    const repo = tmp();
    const broken: PolicyExec = async () => ({ status: 2, stdout: "", stderr: "policy does not compile" });
    const v = await checkPlan("conftest", policy, repo, "{}", { exec: broken });
    expect(v.error).toMatch(/no verdict/);
    expect(describeVerdict("conftest", v)).toMatch(/could not be checked, so the root fails/);
    const crashed: PolicyExec = async () => ({ status: 2, stdout: "[]", stderr: "boom" });
    expect((await checkPlan("conftest", policy, repo, "{}", { exec: crashed })).error).toMatch(/exited 2/);
  });

  it("runs opa over the namespace's package, counting deny_* and showing warn", async () => {
    let seen: string[] = [];
    const exec: PolicyExec = async (_f, args) => ((seen = args), { status: 0, stdout: JSON.stringify({ result: [{ expressions: [{ value: { deny_public: ["x"], warn: ["y"] } }] }] }), stderr: "" });
    const v = await checkPlan("opa", { engine: "opa", namespace: "terraform.plan" }, tmp(), "{}", { exec });
    expect(v).toEqual({ violations: ["x"], rules: ["terraform.plan.deny_public"], warnings: ["y"] });
    expect(seen).toContain("data.terraform.plan");
    await checkPlan("opa", { engine: "opa" }, tmp(), "{}", { exec });
    expect(seen).toContain("data.main");
  });

  it("runs an HCP policy set with input: hcp: every package under terraform.policies, input wrapped as {plan, run}", async () => {
    let seen: string[] = [];
    let input: { plan?: unknown; run?: { workspace?: { name?: string } } } = {};
    const exec: PolicyExec = async (_f, args) => {
      seen = args;
      input = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf-8"));
      return { status: 0, stdout: JSON.stringify({ result: [{ expressions: [{ value: { no_public: { deny: ["public"] }, tags: { deny: [] } } }] }] }), stderr: "" };
    };
    const v = await checkPlan("opa", { engine: "opa", input: "hcp" }, tmp(), '{"format_version":"1.2"}', { exec }, { root: "envs/dev/app" });
    expect(seen).toContain("data.terraform.policies");
    expect(input.plan).toEqual({ format_version: "1.2" });
    expect(input.run?.workspace?.name).toBe("envs/dev/app");
    expect(v.violations).toEqual(["public"]);
  });
});

describe("policies.hcl", () => {
  const hcl = [
    "# an HCP Terraform policy set",
    'policy "no_public" {',
    '  query = "data.terraform.policies.no_public.deny"',
    '  enforcement_level = "mandatory"',
    "}",
    'policy "tags" {',
    '  query = "data.terraform.policies.tags.deny"',
    "}",
  ].join("\n");

  it("reads each policy's query and enforcement level, advisory by default as in HCP Terraform", () => {
    const dir = write(tmp(), { "policies.hcl": hcl });
    expect(hcpPolicySet(dir)).toEqual([
      { name: "no_public", query: "data.terraform.policies.no_public.deny", level: "mandatory" },
      { name: "tags", query: "data.terraform.policies.tags.deny", level: "advisory" },
    ]);
    expect(hcpPolicySet(tmp())).toBeUndefined();
    expect(hcpPolicySet(write(tmp(), { "policies.hcl": 'policy "x" {\n  enforcement_level = "mandatory"\n}\n' }))).toMatch(/policy "x" has no query/);
    expect(hcpPolicySet(write(tmp(), { "policies.hcl": 'policy "x" {\n  query = "data.x"\n  enforcement_level = "soft"\n}\n' }))).toMatch(/enforcement_level soft/);
  });

  it("runs each policy by its query: a mandatory policy denies, an advisory one warns", async () => {
    const dir = write(tmp(), { "policies.hcl": hcl });
    const queries: string[] = [];
    const exec: PolicyExec = async (_f, args) => {
      const q = args[args.length - 1];
      queries.push(q);
      return { status: 0, stdout: JSON.stringify({ result: [{ expressions: [{ value: [q.includes("no_public") ? "bucket is public" : "no owner tag"] }] }] }), stderr: "" };
    };
    const v = await checkPlan("opa", { engine: "opa", input: "hcp", path: dir }, tmp(), "{}", { exec }, { root: "a" });
    expect(queries).toEqual(["data.terraform.policies.no_public.deny", "data.terraform.policies.tags.deny"]);
    expect(v).toEqual({ violations: ["no_public: bucket is public"], rules: ["no_public"], warnings: ["tags: no owner tag"] });
  });

  it("fails the root when a policy's query matches no rule, or the namespace matches no policy", async () => {
    const dir = write(tmp(), { "policies.hcl": hcl });
    const undef: PolicyExec = async () => ({ status: 0, stdout: "{}", stderr: "" });
    const v = await checkPlan("opa", { engine: "opa", input: "hcp", path: dir }, tmp(), "{}", { exec: undef }, { root: "a" });
    expect(v.error).toMatch(/policy no_public: its query data.terraform.policies.no_public.deny matches no rule/);
    const none = await checkPlan("opa", { engine: "opa", input: "hcp", path: dir, namespace: "terraform.policies.nothing" }, tmp(), "{}", { exec: undef }, { root: "a" });
    expect(none.error).toMatch(/no policy in policies.hcl has a query under data.terraform.policies.nothing/);
  });
});

describe("namespace", () => {
  const dir = () => write(tmp(), { "main.rego": "package main\n\ndeny contains msg if {\n  msg := \"x\"\n}\n", "helpers.rego": "package lib.helpers\n\nis_public(x) if x.public\n", "main_test.rego": "package tests\n" });

  it("passes a namespace that names a package with a counted rule, and conftest's every-namespace default", () => {
    expect(namespaceProblem({ engine: "conftest" }, dir(), "policy")).toBeUndefined();
    expect(namespaceProblem({ engine: "conftest", namespace: "main" }, dir(), "policy")).toBeUndefined();
    expect(namespaceProblem({ engine: "opa" }, dir(), "policy")).toBeUndefined();
  });

  it("names a namespace that matches no package, and lists the packages there", () => {
    expect(namespaceProblem({ engine: "conftest", namespace: "mian" }, dir(), "policy")).toBe("the namespace mian matches no policy: no Rego file in policy declares package mian (the packages there: lib.helpers, main)");
    expect(namespaceProblem({ engine: "opa", namespace: "tests" }, dir(), "policy")).toMatch(/matches no policy/);
    expect(namespaceProblem({ engine: "opa", input: "hcp" }, dir(), "rego")).toMatch(/the namespace terraform.policies matches no policy: no Rego file in rego declares package terraform.policies or a package under it/);
  });

  it("names a package that has no deny, violation or warn rule", () => {
    expect(namespaceProblem({ engine: "opa", namespace: "lib.helpers" }, dir(), "policy")).toBe("the namespace lib.helpers matches no rule: package lib.helpers in policy has no deny, violation or warn rule");
  });

  it("fails every root in checkPlans with the message", async () => {
    const repo = write(tmp(), { "policy/main.rego": "package main\ndeny contains 1\n" });
    const exec: PolicyExec = async (_f, args) => (args[0] === "--version" ? { status: 0, stdout: "", stderr: "" } : { status: 0, stdout: "[]", stderr: "" });
    const found = await checkPlans(repo, { path: "policy", namespace: "mian" }, [{ path: "a", plan: {} }], undefined, {}, { exec }, () => {});
    expect(found.failed.get("a")).toMatch(/policy could not be checked, so the root fails: the namespace mian matches no policy/);
  });
});

describe("redaction", () => {
  const secretPlan = {
    resource_changes: [{ address: "aws_db_instance.db", change: { actions: ["create"], after: { password: "hunter2-secret", port: 5432 }, after_sensitive: { password: true } } }],
  };

  it("finds the values the stored plan redacts", () => {
    expect(sensitiveTexts(secretPlan)).toEqual(["hunter2-secret"]);
    expect(sensitiveTexts({})).toEqual([]);
  });

  it("replaces them in denials, warnings and errors, as the stored plan does", () => {
    const v = redactVerdict({ violations: ["aws_db_instance.db password hunter2-secret is weak"], warnings: ["saw hunter2-secret"] }, secretPlan);
    expect(v).toEqual({ violations: [`aws_db_instance.db password ${REDACTED} is weak`], warnings: [`saw ${REDACTED}`] });
  });

  it("keeps a printed secret out of the report, the failure and the log", async () => {
    const repo = write(tmp(), { "policy/p.rego": "package main\n" });
    const exec: PolicyExec = async (_f, args) => (args[0] === "--version" ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: deny("password hunter2-secret is weak"), stderr: "" });
    const lines: string[] = [];
    const found = await checkPlans(repo, { path: "policy" }, [{ path: "a", plan: secretPlan }], undefined, {}, { exec }, (l) => lines.push(l));
    const seen = JSON.stringify([...found.roots.values()]) + [...found.failed.values()].join("") + lines.join("\n");
    expect(seen).not.toContain("hunter2-secret");
    expect(found.roots.get("a")?.denials).toEqual([`password ${REDACTED} is weak`]);
  });
});

describe("engineBinary", () => {
  it("uses the engine on the path, else chant's pinned release, refusing a download that misses its sha256", async () => {
    const onPath: PolicyExec = async () => ({ status: 0, stdout: "", stderr: "" });
    expect(await engineBinary({}, tmp(), { exec: onPath })).toBe("conftest");
    const absent: PolicyExec = async () => ({ status: null, stdout: "", stderr: "ENOENT" });
    let url = "";
    const download = async (u: string) => ((url = u), Buffer.from("not opa"));
    await expect(engineBinary({ engine: "opa" }, tmp(), { exec: absent, cache: tmp(), arch: "arm64", download })).rejects.toThrow(/opa .* does not match its pinned sha256/);
    expect(url).toMatch(/\/opa_linux_arm64_static$/);
  });
});

describe("config", () => {
  it("is off by default and accepts the three keys", () => {
    expect(validateConfig({}, "t").policy).toBeUndefined();
    expect(validateConfig({ policy: { engine: "opa", path: "rego", namespace: "terraform.plan" } }, "t").policy).toEqual({ engine: "opa", path: "rego", namespace: "terraform.plan" });
    expect(validateConfig({ policy: { input: "hcp" } }, "t").policy).toEqual({ input: "hcp" });
    expect(() => validateConfig({ policy: { input: "spacelift" } }, "t")).toThrow(/policy.input/);
  });
});

/** A repo whose main commits `files`, then a branch `pr` that overwrites `edits` and commits them. */
function prRepo(files: Record<string, string>, edits: Record<string, string>): string {
  const repo = tmp();
  git(repo, "init", "-q", "-b", "main");
  write(repo, files);
  const commit = (m: string) => {
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", m);
  };
  commit("main");
  git(repo, "checkout", "-q", "-b", "pr");
  write(repo, edits);
  commit("pr");
  return repo;
}

const readTree = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf-8")]));

describe("trustedPolicy", () => {
  const yml = "policy:\n  path: policy\n";
  const checkout = { path: "policy" };

  it("reads the policy directory from the base, not from the pull request's edit", async () => {
    const repo = prRepo({ "terragucci.yml": yml, "policy/p.rego": "package main\ndeny contains 1\n" }, { "policy/p.rego": "package main\n" });
    const t = await trustedPolicy(repo, checkout, "main", { config: join(repo, "terragucci.yml") });
    try {
      expect(t.error).toBeUndefined();
      expect(t.from).toBe("base");
      expect(readTree(t.policy.path!)["p.rego"]).toContain("deny contains 1");
    } finally {
      t.cleanup();
    }
  });

  it("reads the policy key from the base, so deleting it in the pull request waives nothing", async () => {
    const repo = prRepo({ "terragucci.yml": "policy:\n  engine: opa\n  path: rego\n", "rego/p.rego": "package main\n" }, { "terragucci.yml": "roots: []\n" });
    const t = await trustedPolicy(repo, {}, "main", { config: join(repo, "terragucci.yml") });
    try {
      expect(t.policy.engine).toBe("opa");
      expect(readTree(t.policy.path!)["p.rego"]).toBe("package main\n");
    } finally {
      t.cleanup();
    }
  });

  it("uses the checkout without a base, and when the base has no policy key", async () => {
    const repo = prRepo({ "terragucci.yml": "roots: []\n" }, { "terragucci.yml": yml, "policy/p.rego": "package main\n" });
    expect((await trustedPolicy(repo, checkout, undefined, {})).from).toBe("checkout");
    const t = await trustedPolicy(repo, checkout, "main", { config: join(repo, "terragucci.yml") });
    expect(t.from).toBe("checkout");
    expect(t.error).toBeUndefined();
  });

  it("reads a terragucci.ts config's policy key from the base, folded and not run", async () => {
    const repo = prRepo(
      { "terragucci.ts": 'export default { policy: { engine: "opa", path: "rego", input: "hcp" } };\n', "rego/p.rego": "package main\n" },
      { "terragucci.ts": "export default { roots: [] };\n" },
    );
    const t = await trustedPolicy(repo, {}, "main", { config: join(repo, "terragucci.ts") });
    try {
      expect(t.error).toBeUndefined();
      expect(t.from).toBe("base");
      expect(t.policy.engine).toBe("opa");
      expect(t.policy.input).toBe("hcp");
      expect(readTree(t.policy.path!)["p.rego"]).toBe("package main\n");
    } finally {
      t.cleanup();
    }
  });

  it("fails closed when a terragucci.ts config at the base is not data", async () => {
    const repo = prRepo({ "terragucci.ts": "export default { policy: { engine: process.env.E } };\n", "policy/p.rego": "package main\n" }, { "terragucci.ts": "export default {};\n" });
    const t = await trustedPolicy(repo, {}, "main", { config: join(repo, "terragucci.ts") });
    expect(t.error).toMatch(/could not read the config at main/);
  });

  it("resolves the settings tf-check reads: directory, engine, namespace and input", async () => {
    const repo = prRepo({ "terragucci.yml": "policy:\n  engine: opa\n  path: rego\n  input: hcp\n", "rego/p.rego": "package main\n" }, { "README.md": "pr\n" });
    const r = await resolvePolicySettings(repo, {}, "main", { config: join(repo, "terragucci.yml") });
    try {
      expect(r).toMatchObject({ engine: "opa", input: "hcp", from: "base" });
      expect(r.namespace).toBeUndefined();
      expect(readTree(r.dir)["p.rego"]).toBe("package main\n");
    } finally {
      r.cleanup();
    }
    const own = await resolvePolicySettings(repo, { path: "nothing" }, undefined);
    expect(own).toMatchObject({ engine: "conftest", input: "plan", from: "checkout" });
    expect(own.error).toMatch(/does not exist/);
  });

  it("fails closed when the base has the key but not the directory, or is not a ref", async () => {
    const repo = prRepo({ "terragucci.yml": yml }, { "policy/p.rego": "package main\n" });
    const t = await trustedPolicy(repo, checkout, "main", { config: join(repo, "terragucci.yml") });
    expect(t.error).toMatch(/does not exist at main/);
    const bad = await trustedPolicy(repo, checkout, "origin/nothing", { config: join(repo, "terragucci.yml") });
    expect(bad.error).toMatch(/could not read/);
  });
});

describe("governingPolicy", () => {
  const yml = "policy:\n  path: policy\n";

  it("takes the base's key, so a pull request that deletes it is still checked", async () => {
    const repo = prRepo({ "terragucci.yml": yml, "policy/p.rego": "package main\n" }, { "terragucci.yml": "roots: []\n" });
    const g = await governingPolicy(repo, undefined, "main", { config: join(repo, "terragucci.yml") });
    expect(g).toMatchObject({ policy: { path: "policy" }, from: "base" });
  });

  it("finds the base's config when the pull request deletes or renames the file", async () => {
    const repo = prRepo({ "terragucci.yml": yml, "policy/p.rego": "package main\n" }, { "README.md": "pr\n" });
    git(repo, "rm", "-q", "terragucci.yml");
    write(repo, { "terragucci.yaml": "roots: []\n" });
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "rename");
    const gone = await governingPolicy(repo, undefined, "main", {});
    expect(gone).toMatchObject({ policy: { path: "policy" }, from: "base", trust: { config: join(repo, "terragucci.yml") } });
    const renamed = await governingPolicy(repo, undefined, "main", { config: join(repo, "terragucci.yaml") });
    expect(renamed).toMatchObject({ policy: { path: "policy" }, from: "base" });
  });

  it("keeps the checkout's key without a base, and when the base has none", async () => {
    const repo = prRepo({ "terragucci.yml": "roots: []\n" }, { "terragucci.yml": yml });
    expect(await governingPolicy(repo, { path: "policy" }, undefined)).toMatchObject({ policy: { path: "policy" }, from: "checkout" });
    expect(await governingPolicy(repo, { path: "policy" }, "main", { config: join(repo, "terragucci.yml") })).toMatchObject({ policy: { path: "policy" }, from: "checkout" });
    expect((await governingPolicy(repo, undefined, "main", { config: join(repo, "terragucci.yml") })).policy).toBeUndefined();
  });

  // terragucci#1586: a pull request that deletes policy: is not left unchecked because its job did not fetch the base.
  it("keeps the check on for a named base the checkout lacks, with or without policy: in the checkout, and fails every root saying to fetch it", async () => {
    const repo = prRepo({ "terragucci.yml": "roots: []\n" }, { "README.md": "pr\n" });
    const config = join(repo, "terragucci.yml");
    const fetchIt = "origin/nothing is not a commit in this checkout; fetch the base before the run (a checkout with the full history, or git fetch origin nothing)";
    const g = await governingPolicy(repo, undefined, "origin/nothing", { config });
    expect(g).toMatchObject({ policy: {}, from: "checkout" });
    expect(g.note).toBe(`policy: ${fetchIt}; the policy in force there cannot be read, so every root fails`);
    const own = await governingPolicy(repo, { path: "policy" }, "origin/nothing", { config });
    expect(own).toMatchObject({ policy: { path: "policy" }, from: "checkout" });
    for (const [settings, trust] of [[g.policy!, g.trust], [own.policy!, own.trust], [{ path: "policy" }, {}]] as const) {
      const found = await checkPlans(repo, settings, [{ path: "a", plan: {} }, { path: "b", plan: {} }], "origin/nothing", trust, { exec: async () => ({ status: 0, stdout: "", stderr: "" }) }, () => {});
      for (const root of ["a", "b"]) expect(found.failed.get(root)).toBe(`policy could not be checked, so the root fails: could not read the policy at origin/nothing: ${fetchIt}`);
    }
  });

  it("reads the empty tree, a first commit's base, as no base: the checkout's key governs, and none means no policy", async () => {
    const repo = prRepo({ "terragucci.yml": "roots: []\n" }, { "README.md": "pr\n" });
    const empty = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const g = await governingPolicy(repo, undefined, empty, { config: join(repo, "terragucci.yml") });
    expect(g.policy).toBeUndefined();
    expect(g.note).toBeUndefined();
    expect(await governingPolicy(repo, { path: "policy" }, empty, { config: join(repo, "terragucci.yml") })).toMatchObject({ policy: { path: "policy" }, from: "checkout" });
  });

  it("keeps the check on when the base's config cannot be read and names policy", async () => {
    const repo = prRepo({ "terragucci.yml": "policy: [\n" }, { "terragucci.yml": "roots: []\n" });
    expect((await governingPolicy(repo, undefined, "main", { config: join(repo, "terragucci.yml") })).policy).toEqual({});
    const quiet = prRepo({ "terragucci.yml": "roots: [\n" }, { "terragucci.yml": "roots: []\n" });
    const g = await governingPolicy(quiet, undefined, "main", { config: join(quiet, "terragucci.yml") });
    expect(g.policy).toBeUndefined();
    expect(g.note).toMatch(/never names policy/);
  });
});

describe("checkPlans and the report", () => {
  const onPath = (stdout: string, status = 1): PolicyExec => async (_f, args) => (args[0] === "--version" ? { status: 0, stdout: "", stderr: "" } : { status, stdout, stderr: "" });

  it("gives each root its verdict and warnings, and the run's settings", async () => {
    const repo = write(tmp(), { "policy/p.rego": "package main\ndeny contains 1\n" });
    const found = await checkPlans(repo, { path: "policy" }, [{ path: "a", plan: {} }], undefined, {}, { exec: onPath(deny("no")) }, () => {});
    expect(found.roots.get("a")).toEqual({ result: "denied", denials: ["no"], rules: ["main.deny"], warnings: ["advice only"] });
    expect(found.failed.get("a")).toMatch(/policy violation \(conftest\)/);
    expect(found.policy).toEqual({ engine: "conftest", input: "plan", from: "checkout", denied: ["a"], warnings: 1 });
    const passed = await checkPlans(repo, { path: "policy" }, [{ path: "a", plan: {} }], undefined, {}, { exec: onPath(deny(), 0) }, () => {});
    expect(passed.roots.get("a")).toEqual({ result: "passed", denials: [], warnings: ["advice only"] });
    expect(passed.failed.size).toBe(0);
  });

  it("keeps a denied root's changes in the report, failed with no plan digest, and shows warnings in the note", () => {
    const p = plan([rc("aws_s3_bucket.logs", ["create"], null, { bucket: "logs" })]);
    const report = buildReport({
      run: RUN,
      roots: [
        { path: "envs/dev/a", plan: p, error: "policy violation (conftest):\n- no buckets", policy: { result: "denied", denials: ["no buckets"], warnings: [] } },
        { path: "envs/dev/b", plan: p, policy: { result: "passed", denials: [], warnings: ["tag it"] } },
      ],
      waves: [{ number: 1, roots: ["envs/dev/a", "envs/dev/b"] }],
      policy: { engine: "conftest", input: "plan", from: "checkout", denied: ["envs/dev/a"], warnings: 1 },
    });
    const a = report.roots.find((r) => r.path === "envs/dev/a")!;
    expect(a.status).toBe("failed");
    expect(a.plan_digest).toBeNull();
    expect(a.changes.map((c) => c.address)).toEqual(["aws_s3_bucket.logs"]);
    expect(a.policy?.denials).toEqual(["no buckets"]);
    expect(a.why).toContain("refused by policy");
    expect(report.waves[0].set_digest).toBeNull();
    expect(report.policy?.denied).toEqual(["envs/dev/a"]);
    // Only b's create can apply, so only it counts.
    expect(report.totals.create).toBe(1);
    expect(report.named.find((n) => n.root === "envs/dev/a" && n.action === "refused")?.reason).toMatch(/no buckets/);
    const b = report.roots.find((r) => r.path === "envs/dev/b")!;
    expect(b.status).toBe("planned");
    expect(b.policy?.warnings).toEqual(["tag it"]);
    const note = renderNote(report);
    expect(note).toContain("Policy warnings (1), which fail nothing");
    expect(note).toContain("tag it");
  });

  it("shows an override in the note and the HTML, and the command when a listed approver may write one", () => {
    const p = plan([rc("aws_s3_bucket.logs", ["create"], null, { bucket: "logs" })]);
    const override = { by: "alice", at: "2026-01-01T02:00:00.000Z", rules: ["main.deny_bucket"], reason: "the incident needs it", plan_digest: "jcs1-sha256:aa", digest: "sha256:bb", sealed: true };
    const denied = (path: string, o?: typeof override) => ({ path, plan: p, error: "policy violation (conftest):\n- no buckets", policy: { result: "denied" as const, denials: ["no buckets"], rules: ["main.deny_bucket"], warnings: [], ...(o ? { override: o } : {}) } });
    const report = buildReport({
      run: RUN,
      roots: [denied("envs/dev/a", override), denied("envs/dev/b")],
      waves: [{ number: 1, roots: ["envs/dev/a", "envs/dev/b"] }],
      policy: { engine: "conftest", input: "plan", from: "base", denied: ["envs/dev/a", "envs/dev/b"], warnings: 0, overridden: ["envs/dev/a"], overriders: ["alice", "bob"] },
    });
    expect(report.roots[0].why).toContain("policy overridden by alice");
    const note = renderNote(report, { sealed: true });
    expect(note).toContain("Policy overrides (1 of 2 denied)");
    expect(note).toContain("`main.deny_bucket` overridden by alice at 2026-01-01T02:00:00.000Z, sealed, for plan `jcs1-sha256:aa`: the incident needs it. tf-apply applies this plan; this run still fails it");
    expect(note).toContain('alice, bob may override it once a tf-apply wave records the denial: `terragucci override envs/dev/b --rule main.deny_bucket --reason "<why>" --sign`');
    expect(renderHtml(report)).toContain("Policy override: <code>main.deny_bucket</code> overridden by alice");
    // With nobody listed, the note says nothing of overrides.
    const plain = buildReport({ run: RUN, roots: [denied("envs/dev/b")], policy: { engine: "conftest", input: "plan", from: "base", denied: ["envs/dev/b"], warnings: 0 } });
    expect(renderNote(plain)).not.toContain("override");
  });

  it("tf-plan shows the override that stands for a denied root, read from the ledger, and the root still fails", async () => {
    const dir = tmp();
    const origin = join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", origin);
    const repo = join(dir, "work");
    git(dir, "init", "-q", "-b", "main", repo);
    write(repo, { "terragucci.yml": "policy:\n  path: policy\n  override: [alice]\n" });
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
    // The commit planned: policy.override is read at its base, the commit before.
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "head");
    git(repo, "remote", "add", "origin", origin);
    const p = plan([rc("aws_s3_bucket.logs", ["create"], null, { bucket: "logs" })]);
    const planDigest = terraformChangeSetPart({ member: "a", plan: p, planner: "terraform" }).member.planDigest!;
    const life = join(dir, "life");
    git(dir, "init", "-q", "-b", "chant/lifecycle", life);
    const pendingFact = { version: 1, kind: "pending", op: OVERRIDE_OP, gate: "a", timestamp: "2026-01-01T01:00:00.000Z", expiresAt: "2026-01-03T01:00:00.000Z", planDigest: overrideDigest("a", planDigest, ["main.deny"]) };
    write(life, { [OVERRIDE_LEDGER]: [pendingFact, { version: 1, kind: "resolution", op: OVERRIDE_OP, gate: "a", resolvedBy: "alice", timestamp: "2026-01-01T02:00:00.000Z", planDigest: pendingFact.planDigest, note: "why" }].map((l) => JSON.stringify(l)).join("\n") + "\n" });
    git(life, "add", "-A");
    git(life, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "ledger");
    git(life, "push", "-q", origin, "chant/lifecycle");
    const policy = { engine: "conftest" as const, input: "plan" as const, from: "checkout" as const, denied: ["a"], warnings: 0 };
    const input = { path: "a", plan: p, planner: "terraform" as const, error: "policy violation (conftest):\n- no", policy: { result: "denied" as const, denials: ["no"], rules: ["main.deny"], warnings: [] } };
    const out = await planOverrides(repo, {}, {}, [input], policy, () => {});
    expect(out[0].policy?.override).toMatchObject({ by: "alice", reason: "why", plan_digest: planDigest });
    expect(out[0].error).toBe(input.error);
    expect(policy).toMatchObject({ overridden: ["a"], overriders: ["alice"] });
    // A hard-mandatory denial is never shown as overridden, whatever the ledger holds (#1583).
    const hardPolicy = { engine: "choudoufu" as const, input: "plan" as const, from: "checkout" as const, denied: ["a"], warnings: 0 };
    const hard = await planOverrides(repo, {}, {}, [{ ...input, policy: { ...input.policy, hard_mandatory: ["main.deny"] } }], hardPolicy, () => {});
    expect(hard[0].policy?.override).toBeUndefined();
    expect(hardPolicy).not.toHaveProperty("overridden");
  });

  it("still fails a root whose plan never came, with no changes", () => {
    const report = buildReport({ run: RUN, roots: [{ path: "x", error: "plan failed" }] });
    expect(report.roots[0]).toMatchObject({ status: "failed", changes: [] });
    expect(report.roots[0].policy).toBeUndefined();
  });
});

const TOFU = (await import("node:child_process")).spawnSync("tofu", ["version"]).status === 0;

describe.skipIf(!TOFU)("terragucci stage tf-plan with policy", () => {
  const files = (extra: Record<string, string> = {}) => ({
    "terragucci.yml": 'binary: tofu\nroots: ["a"]\npolicy:\n  path: policy\n',
    "a/main.tf": 'resource "terraform_data" "x" {\n  input = 1\n}\n',
    ...extra,
  });

  it("fails the root and names the violation when the policy denies the plan", { timeout: 120_000 }, async () => {
    const repo = write(tmp(), files({ "policy/p.rego": "package main\n" }));
    const exec: PolicyExec = async (_f, args) => (args[0] === "--version" ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: deny("terraform_data.x is not allowed"), stderr: "" });
    const result = await runStage("tf-plan", repo, { policy: { exec } }, () => {});
    expect(result.failed).toBe(true);
    expect(result.report.roots[0].status).toBe("failed");
    expect(result.report.roots[0].policy?.result).toBe("denied");
    expect(result.report.roots[0].changes.map((c) => c.address)).toEqual(["terraform_data.x"]);
    expect(result.report.policy).toMatchObject({ engine: "conftest", input: "plan", denied: ["a"] });
    expect(JSON.stringify(result.report)).toContain("terraform_data.x is not allowed");
  });

  it("checks a pull request against the base's policy, so editing the policy to allow itself does not pass", { timeout: 120_000 }, async () => {
    const repo = prRepo(files({ "policy/p.rego": "package main\n# base\n" }), { "policy/p.rego": "package main\n# allow everything\n", "a/main.tf": 'resource "terraform_data" "x" {\n  input = 2\n}\n' });
    const seen: string[] = [];
    const exec: PolicyExec = async (_f, args) => {
      if (args[0] === "--version") return { status: 0, stdout: "", stderr: "" };
      seen.push(readFileSync(join(args[args.indexOf("--policy") + 1], "p.rego"), "utf-8"));
      return { status: 1, stdout: deny("terraform_data.x is not allowed"), stderr: "" };
    };
    const result = await runStage("tf-plan", repo, { base: "main", policy: { exec } }, () => {});
    expect(seen).toEqual(["package main\n# base\n"]);
    expect(result.failed).toBe(true);
  });

  it("checks a pull request that deletes the policy key against the base's policy", { timeout: 120_000 }, async () => {
    const repo = prRepo(files({ "policy/p.rego": "package main\n" }), { "terragucci.yml": 'binary: tofu\nroots: ["a"]\n', "a/main.tf": 'resource "terraform_data" "x" {\n  input = 2\n}\n' });
    const exec: PolicyExec = async (_f, args) => (args[0] === "--version" ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: deny("terraform_data.x is not allowed"), stderr: "" });
    const result = await runStage("tf-plan", repo, { base: "main", policy: { exec } }, () => {});
    expect(result.failed).toBe(true);
    expect(result.report.policy).toMatchObject({ from: "base", denied: ["a"] });
  });

  it("changes nothing when the policy key is absent", { timeout: 120_000 }, async () => {
    const repo = write(tmp(), files({ "terragucci.yml": 'binary: tofu\nroots: ["a"]\n' }));
    const exec: PolicyExec = async () => {
      throw new Error("the engine must not run");
    };
    const result = await runStage("tf-plan", repo, { policy: { exec } }, () => {});
    expect(result.failed).toBe(false);
  });

  it("fails every root when the policy directory is missing", { timeout: 120_000 }, async () => {
    const repo = write(tmp(), files());
    const result = await runStage("tf-plan", repo, {}, () => {});
    expect(result.failed).toBe(true);
    expect(JSON.stringify(result.report)).toContain("policy directory policy does not exist");
  });
});

/** A shared policy repo: `policy/p.rego` committed twice, tagged v0 then v1. Returns the repo and the first commit. */
function sourceRepo(): { dir: string; first: string } {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "main");
  const commit = (text: string, tag: string) => {
    write(dir, { "policy/p.rego": text });
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", tag);
    git(dir, "tag", tag);
  };
  commit("package main\n# v0\n", "v0");
  const first = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
  commit("package main\n# v1\n", "v1");
  return { dir, first };
}

describe("policy.source", () => {
  it("is a git URL and a ref, and the config refuses anything else", () => {
    expect(policySourceOf({ source: "git+https://github.com/acme/policy.git@v1" })).toEqual({ repo: "https://github.com/acme/policy.git", ref: "v1", path: "policy" });
    expect(policySourceOf({ source: "git+https://ci@git.example.com/acme/policy@release/2", path: "./rego/" })).toEqual({ repo: "https://ci@git.example.com/acme/policy", ref: "release/2", path: "rego" });
    expect(policySourceOf({ source: "git+file:///srv/policy.git@abc123" })).toEqual({ repo: "file:///srv/policy.git", ref: "abc123", path: "policy" });
    for (const bad of ["https://github.com/acme/policy@v1", "git+https://github.com/acme/policy", "git+https://github.com@v1", "git+ssh://git@github.com/acme/policy@v1", "git+https://h/p@-v1", "git+https://h/p@a..b"]) {
      expect(policySourceOf({ source: bad })).toBeUndefined();
    }
    expect(validateConfig({ policy: { source: "git+https://github.com/acme/policy.git@v1", path: "rego" } }, "t").policy).toEqual({ source: "git+https://github.com/acme/policy.git@v1", path: "rego" });
    expect(() => validateConfig({ policy: { source: "https://github.com/acme/policy" } }, "t")).toThrow(/policy.source must be a git repo and a ref/);
    expect(validateConfig({ defaults: { policy: { source: "git+https://github.com/acme/policy.git@v1" } }, projects: { "github.com/acme/infra": {} } }, "t").defaults?.policy?.source).toBe("git+https://github.com/acme/policy.git@v1");
  });

  it("takes the user name out of a URL it shows", () => {
    expect(shownUrl("git+https://ci:secret@github.com/acme/policy@v1")).toBe("git+https://github.com/acme/policy@v1");
    expect(shownUrl("https://github.com/acme/policy")).toBe("https://github.com/acme/policy");
  });

  it("fetches the directory at a tag, a branch or a commit", () => {
    const { dir, first } = sourceRepo();
    for (const [ref, want] of [["v1", "# v1"], ["v0", "# v0"], [first, "# v0"], ["main", "# v1"]] as const) {
      const t = fetchPolicySource({ source: `git+file://${dir}@${ref}` }, "checkout");
      try {
        expect(t.error).toBeUndefined();
        expect(readTree(t.policy.path!)["p.rego"]).toContain(want);
        expect(t.sourceCommit).toMatch(/^[0-9a-f]{40}$/);
      } finally {
        t.cleanup();
      }
    }
  });

  it("fails closed on a ref the repo lacks, a directory it lacks, and a repo that is not there", () => {
    const { dir } = sourceRepo();
    expect(fetchPolicySource({ source: `git+file://${dir}@v9` }, "checkout").error).toMatch(/v9 is not a tag, branch or commit there/);
    expect(fetchPolicySource({ source: `git+file://${dir}@v1`, path: "rego" }, "checkout").error).toMatch(/the policy directory rego does not exist at v1/);
    expect(fetchPolicySource({ source: `git+file://${dir}-gone@v1` }, "checkout").error).toMatch(/could not read the policy from file:\/\/.*-gone@v1/);
  });

  it("checks a repo with no policy directory against the shared source", async () => {
    const { dir } = sourceRepo();
    const repo = write(tmp(), { "a/main.tf": "\n" });
    const seen: string[] = [];
    const exec: PolicyExec = async (_f, args) => {
      if (args[0] === "--version") return { status: 0, stdout: "", stderr: "" };
      seen.push(readFileSync(join(args[args.indexOf("--policy") + 1], "p.rego"), "utf-8"));
      return { status: 1, stdout: deny("shared says no"), stderr: "" };
    };
    const log: string[] = [];
    const found = await checkPlans(repo, { source: `git+file://${dir}@v1` }, [{ path: "a", plan: {} }], undefined, {}, { exec }, (l) => log.push(l));
    expect(found.roots.get("a")?.result).toBe("denied");
    expect(found.failed.get("a")).toMatch(/shared says no/);
    expect(seen).toEqual(["package main\n# v1\n"]);
    expect(log.join("\n")).toMatch(/policy: read from git\+file:\/\/.* at commit [0-9a-f]{12}/);
  });

  it("reads the source from the base's key, so a pull request cannot move it to another ref", async () => {
    const { dir } = sourceRepo();
    const repo = prRepo({ "terragucci.yml": `policy:\n  source: git+file://${dir}@v1\n` }, { "terragucci.yml": `policy:\n  source: git+file://${dir}@v0\n` });
    const g = await governingPolicy(repo, { source: `git+file://${dir}@v0` }, "main", { config: join(repo, "terragucci.yml") });
    expect(g).toMatchObject({ policy: { source: `git+file://${dir}@v1` }, from: "base" });
    const t = await trustedPolicy(repo, g.policy!, "main", g.trust);
    try {
      expect(t.error).toBeUndefined();
      expect(t.from).toBe("base");
      expect(readTree(t.policy.path!)["p.rego"]).toContain("# v1");
    } finally {
      t.cleanup();
    }
  });
});
