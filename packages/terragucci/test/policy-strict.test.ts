// A policy that cannot be read, or a builtin that fails inside a rule, fails
// the root instead of passing it (#1576, #1577). These run the real engines
// (OPA 1.21.4, conftest 0.71.1): set TG_TEST_OPA and TG_TEST_CONFTEST to their
// paths, or put them on the PATH; a missing engine skips its tests.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { checkPlan, checkPlans, namespaceProblem, type PolicyExec } from "../src/report/policy";
import { tmp, write } from "./helpers";

const found = (name: string, env: string | undefined): string | undefined => {
  const bin = env || name;
  return spawnSync(bin, name === "opa" ? ["version"] : ["--version"], { encoding: "utf-8" }).status === 0 ? bin : undefined;
};
const OPA = found("opa", process.env.TG_TEST_OPA);
const CONFTEST = found("conftest", process.env.TG_TEST_CONFTEST);

const sized = (size: string) => JSON.stringify({ format_version: "1.2", size });
const RULE = (pkg: string, input = "input.size") => `package ${pkg}\n\ndeny contains msg if {\n  to_number(${input}) > 10\n  msg := "too big"\n}\n`;
const HCL = 'policy "big" {\n  query = "data.terraform.policies.big.deny"\n  enforcement_level = "mandatory"\n}\n';

describe("checkHcpSet asks opa for strict builtin errors", () => {
  it("passes --strict-builtin-errors to every policy's eval", async () => {
    const dir = write(tmp(), { "policies.hcl": HCL });
    let args: string[] = [];
    const exec: PolicyExec = async (_f, a) => ((args = a), { status: 0, stdout: JSON.stringify({ result: [{ expressions: [{ value: [] }] }] }), stderr: "" });
    await checkPlan("opa", { engine: "opa", input: "hcp", path: dir }, tmp(), "{}", { exec }, { root: "a" });
    expect(args).toContain("--strict-builtin-errors");
  });
});

describe("the namespace check counts an outcome's rules only where it is read (#1584)", () => {
  it("counts allow_unattended only with it in outcomes, and hold only with hold, under opa", () => {
    const dir = write(tmp(), { "p.rego": 'package main\n\nallow_unattended if { input.size == "never" }\n' });
    expect(namespaceProblem({ engine: "opa", outcomes: ["deny", "hold"] }, dir, "policy")).toBe("the namespace main matches no rule: package main in policy has no deny, violation or warn rule");
    expect(namespaceProblem({ engine: "opa", outcomes: ["deny", "allow_unattended"] }, dir, "policy")).toBeUndefined();
  });
});

describe.skipIf(!OPA)("opa, real engine", () => {
  const run = (policy: Record<string, string>, settings: object, size = "20") => {
    const repo = write(tmp(), policy);
    return checkPlan(OPA!, { engine: "opa", path: ".", ...settings }, repo, sized(size), {}, { root: "a" });
  };

  it("denies size 20 and fails the root for size big, naming the builtin (#1576)", async () => {
    const files = { "p.rego": RULE("main") };
    expect((await run(files, {}, "20")).violations).toEqual(["too big"]);
    const v = await run(files, {}, "big");
    expect(v.error).toMatch(/to_number/);
  });

  it("does the same through an HCP policy set (#1576 row 3)", async () => {
    const files = { "policies.hcl": HCL, "big.rego": RULE("terraform.policies.big", "input.plan.size") };
    const set = { input: "hcp" };
    expect((await run(files, set, "20")).violations).toEqual(["big: too big"]);
    const v = await run(files, set, "big");
    expect(v.error).toMatch(/to_number/);
  });

  it("fails a directory with no rule opa reads, naming the packages and the rule names (#1577)", async () => {
    const wrongPackage = await run({ "p.rego": RULE("other") }, {});
    expect(wrongPackage.error).toMatch(/other/);
    expect(wrongPackage.error).toMatch(/deny/);
    const misspelled = await run({ "p.rego": "package main\n\ndeni contains msg if { msg := \"x\" }\n" }, {});
    expect(misspelled.error).toMatch(/main/);
    expect(misspelled.error).toMatch(/violation/);
    const empty = await run({ "README.md": "no rego here\n" }, {});
    expect(empty.error).toBeDefined();
  });

  const ALLOW = (pkg: string) => `package ${pkg}\n\nallow_unattended if {\n  input.size == "never"\n}\n`;
  const HOLD = 'package main\n\nhold contains msg if {\n  input.size == "never"\n  msg := "x"\n}\n';

  it("counts allow_unattended as a rule with it in outcomes: it passes when it does not match, fails in a package opa does not read", async () => {
    const outcomes = { outcomes: ["deny", "allow_unattended"] };
    expect(await run({ "p.rego": ALLOW("main") }, outcomes, "5")).toEqual({ violations: [] });
    const wrong = await run({ "p.rego": ALLOW("other") }, outcomes, "5");
    expect(wrong.error).toMatch(/other/);
    expect(wrong.error).toMatch(/allow_unattended/);
  });

  it("counts hold and allow_unattended only when outcomes names them (#1584)", async () => {
    const reads = "opa reads package main, and counts rules named deny, violation or warn, or one of them with a _<name> suffix such as deny_public_bucket, other than a default alone; opa reads set and complete rules, and no function or object rule";
    expect((await run({ "p.rego": ALLOW("main") }, {}, "5")).error).toBe(`the policy directory defines package main, and none has a rule terragucci reads: ${reads}; a hold or allow_unattended rule (here allow_unattended) counts only with engine: opa and that outcome in policy.outcomes`);
    expect((await run({ "p.rego": HOLD }, { outcomes: ["deny"] }, "5")).error).toMatch(/^the policy directory defines package main, and none has a rule terragucci reads: .*here hold\)/);
    expect((await run({ "p.rego": HOLD }, { outcomes: ["deny", "allow_unattended"] }, "5")).error).toMatch(/counts rules named deny, violation, warn or allow_unattended, .*here hold\)/);
    expect((await run({ "p.rego": ALLOW("main") }, { outcomes: ["deny", "hold"] }, "5")).error).toMatch(/counts rules named deny, violation, warn or hold, .*here allow_unattended\)/);
    expect(await run({ "p.rego": HOLD }, { outcomes: ["deny", "hold"] }, "5")).toEqual({ violations: [] });
  });

  it("does not count a function named like a rule, which never appears in the package's value", async () => {
    const fn = await run({ "p.rego": "package main\n\ndeny(x) := msg if { msg := x }\n" }, {}, "5");
    expect(fn.error).toMatch(/^the policy directory defines package main, and none has a rule terragucci reads/);
  });

  it("still passes a policy whose rules exist and do not match", async () => {
    const v = await run({ "p.rego": RULE("main") }, {}, "5");
    expect(v).toEqual({ violations: [] });
  });
});

describe.skipIf(!CONFTEST)("conftest, real engine", () => {
  const run = (policy: Record<string, string>, settings: object, size = "20") => {
    const repo = write(tmp(), policy);
    return checkPlan(CONFTEST!, { engine: "conftest", path: ".", ...settings }, repo, sized(size), {}, { root: "a" });
  };

  it("denies size 20 and fails the root for size big, naming the builtin (#1576)", async () => {
    const files = { "p.rego": RULE("main") };
    expect((await run(files, {}, "20")).violations).toEqual(["too big"]);
    const v = await run(files, {}, "big");
    expect(v.error).toMatch(/to_number/);
  });

  it("fails a directory with no rule conftest reads (#1577)", async () => {
    const noRule = await run({ "p.rego": "package main\n\ndeni contains msg if { msg := \"x\" }\n" }, {});
    expect(noRule.error).toMatch(/main/);
    expect(noRule.error).toMatch(/deny/);
    const empty = await run({ "README.md": "no rego here\n" }, {});
    expect(empty.error).toBeDefined();
  });

  it("counts neither hold nor allow_unattended, which conftest does not read (#1584)", async () => {
    const allow = `package main\n\nallow_unattended if {\n  input.size == "never"\n}\n`;
    const hold = 'package main\n\nhold contains msg if {\n  input.size == "never"\n  msg := "x"\n}\n';
    const reads = "conftest reads every package, and counts rules named deny, violation or warn, or one of them with a _<name> suffix such as deny_public_bucket, other than a default alone; conftest reads only set rules (deny contains msg if { ... }) and rules whose value is an array or a set";
    expect((await run({ "p.rego": allow }, {}, "5")).error).toBe(`the policy directory defines package main, and none has a rule terragucci reads: ${reads}; a hold or allow_unattended rule (here allow_unattended) counts only with engine: opa and that outcome in policy.outcomes`);
    expect((await run({ "p.rego": hold }, {}, "5")).error).toBe("terragucci cannot read a rule: main.hold (p.rego:3) is a hold rule, and conftest never runs hold rules; a hold needs engine opa");
    const wrong = await run({ "p.rego": allow.replace("main", "other") }, { namespace: "main" }, "5");
    expect(wrong.error).toMatch(/^the policy directory defines package other, and none has a rule terragucci reads: conftest reads package main/);
  });

  it("still passes a policy whose rules exist and do not match", async () => {
    expect((await run({ "p.rego": RULE("main") }, {}, "5")).violations).toEqual([]);
  });
});

// terragucci runs conftest and opa itself, so its run gets the checks chant's own run has: a rule the engine would
// pass even when it matches, read from every file the engines read (dot entries, a file path), fails the root (#1591).
describe("rules an engine does not read fail the root, whatever else matches (#1591)", () => {
  const MAIN = (body: string) => `package main\n\n${body}\n`;
  const OBJECT = (name: string, size: string) => `${name}[k] := "too big" if {\n  input.size == "${size}"\n  k := "a"\n}`;
  const run = (bin: string, engine: "opa" | "conftest", policy: Record<string, string>, settings: object = {}, size = "20") =>
    checkPlan(bin, { engine, path: ".", ...settings }, write(tmp(), policy), sized(size), {}, { root: "a" });
  const runs = async (engine: "opa" | "conftest", policy: Record<string, string>, settings: object = {}) => {
    const out = await checkPlans(write(tmp(), policy), { engine, path: "policy", ...settings }, [{ path: "a", plan: JSON.parse(sized("20")) }], undefined, {}, {}, () => {});
    return out.roots.get("a")!;
  };

  describe.skipIf(!OPA)("opa", () => {
    it("fails an object-valued deny rule that matched, as chant does", async () => {
      expect((await run(OPA!, "opa", { "p.rego": MAIN(OBJECT("deny", "20")) })).error).toBe(
        'opa gave a rule value terragucci does not read: main.deny is an object {"a":"too big"}. A deny, violation or hold rule is read when its value is a set or an array of messages, true, or a message; write it as deny contains msg if { ... }',
      );
    });

    it("fails an object deny rule beside an allow_unattended rule that matched", async () => {
      const files = { "p.rego": MAIN(`allow_unattended if { input.size == "20" }\n\n${OBJECT("deny", "99")}`) };
      const v = await run(OPA!, "opa", files, { outcomes: ["deny", "allow_unattended"] });
      expect(v.allows).toBeUndefined();
      expect(v.error).toMatch(/^terragucci cannot read a rule: main\.deny \(p\.rego:5\) is an object rule/);
    });

    it("fails a default-only deny rule, which never matches", async () => {
      expect((await run(OPA!, "opa", { "p.rego": MAIN("default deny := false") })).error).toMatch(/^the policy directory defines package main, and none has a rule terragucci reads: .*other than a default alone/);
    });

    it("reads a rule in a dot directory as the engine does: it counts, and an object rule there fails", async () => {
      expect(await run(OPA!, "opa", { ".rules/p.rego": MAIN('deny contains "big" if { input.size == "99" }') })).toEqual({ violations: [] });
      const v = await run(OPA!, "opa", { "p.rego": MAIN('deny contains "no" if { input.size == "99" }'), ".rules/q.rego": MAIN(OBJECT("deny_x", "99")) });
      expect(v.error).toMatch(/^terragucci cannot read a rule: main\.deny_x \(\.rules\/q\.rego:3\) is an object rule/);
    });

    it("reads a policy path that is one file: its namespace and its hard-mandatory annotation", async () => {
      const r = await runs("opa", { "policy/p.rego": MAIN('# terragucci: hard-mandatory\ndeny contains "big" if { input.size == "20" }') }, { path: "policy/p.rego" });
      expect(r).toMatchObject({ result: "denied", denials: ["big"], rules: ["main.deny"], hard_mandatory: ["main.deny"] });
    });
  });

  describe.skipIf(!CONFTEST)("conftest", () => {
    it("fails a matched set item that is not a message, which conftest skips", async () => {
      expect((await run(CONFTEST!, "conftest", { "p.rego": MAIN('deny contains 1 if { input.size == "20" }') })).error).toBe(
        "conftest skips a set item that is not a message, and passes the rule even when it matches: main.deny gives 1, an item that is not a message. A deny or violation item is read when it is a non-empty string or an object with a non-empty string msg; write it as deny contains msg if { ... } with msg a string",
      );
      expect((await run(CONFTEST!, "conftest", { "p.rego": MAIN('deny contains "" if { input.size == "20" }') })).error).toMatch(/main\.deny gives "", an empty message/);
      // Its rule does not reach the verdict when nothing is skipped.
      expect((await run(CONFTEST!, "conftest", { "p.rego": MAIN('deny contains "big" if { input.size == "20" }') })).rules).toEqual(["main.deny"]);
    });

    it("fails an object or a complete deny rule, and a default alone, which conftest passes", async () => {
      expect((await run(CONFTEST!, "conftest", { "p.rego": MAIN(OBJECT("deny", "20")) })).error).toBe(
        "terragucci cannot read a rule: main.deny (p.rego:3) is an object rule, and conftest reads only set rules, so it passes even when it matches; write it as deny contains msg if { ... }",
      );
      const complete = await run(CONFTEST!, "conftest", { "p.rego": MAIN('deny contains "no" if { input.size == "99" }\n\ndeny_x := "big" if { input.size == "20" }') });
      expect(complete.error).toMatch(/^terragucci cannot read a rule: main\.deny_x \(p\.rego:5\) is a complete rule, .*or set engine opa$/);
      expect((await run(CONFTEST!, "conftest", { "p.rego": MAIN("default deny := false") })).error).toMatch(/main\.deny \(p\.rego:3\) is a complete rule/);
    });

    it("reads a rule in a dot directory as the engine does", async () => {
      expect(await run(CONFTEST!, "conftest", { ".rules/p.rego": MAIN('deny contains "big" if { input.size == "99" }') })).toEqual({ violations: [] });
      const v = await run(CONFTEST!, "conftest", { "p.rego": MAIN('deny contains "no" if { input.size == "99" }'), ".rules/q.rego": MAIN(OBJECT("deny_x", "20")) });
      expect(v.error).toMatch(/^terragucci cannot read a rule: main\.deny_x \(\.rules\/q\.rego:3\) is an object rule/);
    });

    it("reads the hard-mandatory annotation of a policy path that is one file", async () => {
      const r = await runs("conftest", { "policy/p.rego": MAIN('# terragucci: hard-mandatory\ndeny contains "big" if { input.size == "20" }') }, { path: "policy/p.rego" });
      expect(r).toMatchObject({ result: "denied", hard_mandatory: ["main.deny"] });
    });
  });
});
