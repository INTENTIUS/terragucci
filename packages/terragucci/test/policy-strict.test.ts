// A policy that cannot be read, or a builtin that fails inside a rule, fails
// the root instead of passing it (#1576, #1577). These run the real engines
// (OPA 1.21.4, conftest 0.71.1): set TG_TEST_OPA and TG_TEST_CONFTEST to their
// paths, or put them on the PATH; a missing engine skips its tests.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { checkPlan, type PolicyExec } from "../src/report/policy";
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

  it("counts allow_unattended as a rule: it passes when it does not match, fails in a package opa does not read", async () => {
    expect(await run({ "p.rego": ALLOW("main") }, {}, "5")).toEqual({ violations: [] });
    const wrong = await run({ "p.rego": ALLOW("other") }, {}, "5");
    expect(wrong.error).toMatch(/other/);
    expect(wrong.error).toMatch(/allow_unattended/);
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

  it("counts allow_unattended as a rule: it passes when it does not match, fails in a namespace conftest does not read", async () => {
    const allow = `package main\n\nallow_unattended if {\n  input.size == "never"\n}\n`;
    expect((await run({ "p.rego": allow }, {}, "5")).error).toBeUndefined();
    const wrong = await run({ "p.rego": allow.replace("main", "other") }, { namespace: "main" }, "5");
    expect(wrong.error).toMatch(/allow_unattended/);
  });

  it("still passes a policy whose rules exist and do not match", async () => {
    expect((await run({ "p.rego": RULE("main") }, {}, "5")).violations).toEqual([]);
  });
});
