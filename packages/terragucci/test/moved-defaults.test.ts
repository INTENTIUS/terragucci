// The defaults chant's product contract moved: what a config that leaves the
// setting out gets now, that the old value set explicitly still does what it
// did, and the line `config check` prints for each.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutApproval, quorumOf } from "../src/approval";
import { defaultApprovalOf, loadConfig, opensDriftPr, responseTo, validateConfig, type TerragucciConfig } from "../src/config";
import { environmentWaves } from "../src/environments";
import { movedDefaults } from "../src/moved-defaults";
import { renderPipeline, type PipelineInput } from "../src/render";
import { tmp, write } from "./helpers";

const config = (c: unknown): TerragucciConfig => validateConfig(c, "t");
const notices = (c: unknown, dir = tmp()): string[] => movedDefaults(dir, config(c));
const pipeline = (respond?: PipelineInput["respond"]): string =>
  JSON.stringify(renderPipeline({ forge: "forgejo", binary: "tofu", version: "1.10.6", image: "img:1", layers: [["app"]], env: {}, drift: "0 6 * * *", ...(respond ? { respond } : {}) }));

const RULE = { roots: ["envs/prod/**"], count: 2 };

describe("respond.drift", () => {
  it("is issue: the drift job opens no pull request", () => {
    expect(responseTo({}, "drift")).toBe("issue");
    expect(opensDriftPr({})).toBe(false);
    expect(pipeline()).not.toContain("respond drift");
    expect(pipeline()).toBe(pipeline({ drift: "issue" }));
  });

  it("pull-request and attribute still open one, and say nothing in config check", () => {
    expect(pipeline({ drift: "pull-request" })).toContain("respond drift");
    expect(pipeline({ drift: "attribute" })).toContain("respond drift");
    expect(notices({ drift: "0 6 * * *", respond: { drift: "pull-request" } }).join("\n")).not.toContain("respond.drift");
  });

  it("the notices: the issue, one for each root, and the exit code", () => {
    expect(notices({ drift: "0 6 * * *" })).toEqual([
      "terragucci: a drift check that finds drift exits 2; it exited 0. The generated drift job reports the drift and stays green, and a script of your own that runs the check sees the code",
      "terragucci: drift the scheduled check finds is kept as an issue; it opened a pull-request; set respond.drift: pull-request to keep it",
      "terragucci: drift is kept as one issue per target, where one issue covered the whole repository; the next run opens an issue for each that drifted and closes the old one",
    ]);
    expect(notices({})).toEqual([]);
  });
});

describe("approvals with approval_rules", () => {
  it("come from the pull request's review, and a rule leaves out the author", () => {
    expect(defaultApprovalOf({})).toBe("ledger");
    expect(defaultApprovalOf({ approval_rules: [] })).toBe("ledger");
    expect(defaultApprovalOf({ approval_rules: [RULE] })).toBe("pr-review");
    expect(checkoutApproval(tmp(), config({ approval_rules: [RULE] }))).toMatchObject({ mode: "pr-review", source: "the default with approval_rules" });
    expect(quorumOf([RULE])).toEqual([{ targets: ["envs/prod/**"], count: 2, notAuthor: true }]);
    // The review proves its reviewer, so roles need no approval key beside them.
    expect(() => config({ approval_rules: [{ ...RULE, roles: ["platform"] }] })).not.toThrow();
  });

  it("the old values set explicitly keep the ledger and count the author", () => {
    const kept = config({ approval: "ledger", approval_rules: [{ ...RULE, not_author: false }] });
    expect(checkoutApproval(tmp(), kept)?.mode).toBe("ledger");
    expect(quorumOf(kept.approval_rules!)).toEqual([{ targets: ["envs/prod/**"], count: 2 }]);
    expect(movedDefaults(tmp(), kept)).toEqual([]);
  });

  it("approval: ledger with a rule that says nothing about the author is a config that runs", () => {
    expect(() => config({ approval: "ledger", approval_rules: [RULE] })).not.toThrow();
    expect(() => config({ approval: "ledger", approval_rules: [{ ...RULE, not_author: true }] })).toThrow(/approval: ledger does not prove/);
  });

  it("the notices", () => {
    expect(notices({ approval_rules: [RULE] })).toEqual([
      "terragucci: with approval_rules set, an approval is the pull request's review (pr-review); it was a row in the ledger, so an approval given with the approve command counts only when it is signed; set approval: ledger to keep it",
      "terragucci: a rule of approval_rules needs an approver who is not the change's author; the author's own approval counted before; set not_author: false on a rule to count the author. Under approval: ledger the approver has to be proven, so sign approvals or set it there",
    ]);
  });

  it("stay the ledger's on Prow, which has no review to read, with no notice of the source", () => {
    expect(defaultApprovalOf({ runtime: "prow", approval_rules: [RULE] })).toBe("ledger");
  });
});

describe("the waves' order", () => {
  const environments = { prod: { roots: ["prod/*"] }, dev: { roots: ["dev/*"] }, staging: { roots: ["staging/*"] } };
  const order = new Map([["dev/app", new Set(["dev/net"])], ["prod/app", new Set(["prod/net"])]]);
  const layers = [["dev/net", "prod/net", "staging/app"], ["dev/app", "prod/app"]];

  it("is by environment, then by dependency inside each", () => {
    expect(environmentWaves(layers, order, { environments })).toEqual({ layers: [["dev/net"], ["dev/app"], ["staging/app"], ["prod/net"], ["prod/app"]], notes: [] });
  });

  it("follows promotion where it is set, and says which root a dependency moved", () => {
    expect(environmentWaves([["prod/a", "staging/app"], ["dev/a"]], new Map([["dev/a", new Set(["prod/a"])]]), { environments, promotion: ["staging", "dev", "prod"] })).toEqual({
      layers: [["staging/app"], ["prod/a"], ["dev/a"]],
      notes: ["dev/a applies with prod: it reads prod/a"],
    });
  });

  it("is the dependency's with one environment or none", () => {
    expect(environmentWaves(layers, order, {}).layers).toBe(layers);
    expect(environmentWaves(layers, order, { environments: { prod: environments.prod } }).layers).toBe(layers);
  });

  it("the notice", () => {
    expect(notices({ environments })).toEqual([
      "terragucci: init orders the waves by environment, and by dependency inside each; it ordered them by dependency alone. A target that reads one of a later environment applies with it; the waves change when init next writes them",
    ]);
    expect(notices({ environments: { prod: environments.prod } })).toEqual([]);
  });
});

describe("the other notices", () => {
  it("none for a config no moved default reaches: the run in a folder names its config itself (./config-lookup.test.ts)", () => {
    expect(movedDefaults(tmp(), config({}))).toEqual([]);
  });

  it("which audit command writes, with a reports bucket", () => {
    const bucket = { bucket: "s3://reports" };
    expect(notices({ reports: bucket })).toEqual([
      "terragucci: audit reads the trail and stores nothing; audit record builds the record and stores it; a step that runs audit with no table still writes the record, and says so. Change it to audit record",
    ]);
    expect(notices({})).toEqual([]);
    // A control repo's bucket is its defaults'.
    expect(notices({ defaults: { reports: bucket }, projects: { "github.com/a/x": {} } }).filter((n) => n.includes("audit record"))).toHaveLength(1);
  });

  it("the plan identity of an apply before merge, where the config names one", async () => {
    const identity = { plan_role: "arn:aws:iam::111111111111:role/plan", apply_role: "arn:aws:iam::111111111111:role/apply" };
    const said = "terragucci: the plan of an apply before merge is made with the plan identity; it was made with the apply identity, which a job now takes only once that commit and its plan are approved. Write the CI files again; where the plan reads with a permission the apply role alone had, grant it to the role identity.plan names, or name another role there";
    // As a checkout's config is read, whose `identity` the loader folds.
    const read = async (c: unknown): Promise<string[]> => {
      const dir = write(tmp(), { "terragucci.yml": JSON.stringify(c) });
      return movedDefaults(dir, await loadConfig(join(dir, "terragucci.yml")));
    };
    expect(await read({ forge: "github", identity, apply: { when: "pull-request" } })).toEqual([said]);
    expect(await read({ forge: "github", identity, apply: { when: "merge" } })).toEqual([]);
    expect(await read({ forge: "github", apply: { when: "pull-request" } })).toEqual([]);
  });

  it("an apply before merge with an apply identity alone is refused, naming the plan identity to set", async () => {
    for (const [cloud, identity] of [["aws", { apply: { aws: "arn:aws:iam::111111111111:role/apply" } }], ["gcp", { gcp: { workload_identity_provider: "projects/1/locations/global/workloadIdentityPools/p/providers/q" }, apply: { gcp: "apply@acme.iam.gserviceaccount.com" } }]] as const) {
      const dir = write(tmp(), { "terragucci.yml": JSON.stringify({ forge: "github", identity, apply: { when: "pull-request" } }) });
      const why = await loadConfig(join(dir, "terragucci.yml")).then(() => "", (e: Error & { problems?: string[] }) => [e.message, ...(e.problems ?? [])].join("\n"));
      expect(why).toContain(`apply.when: an apply before merge plans with the plan identity, and identity.plan.${cloud} names none; set identity.plan.${cloud} to a read-only identity (the apply identity serves an approved plan)`);
    }
    const alone = { forge: "github", binary: "tofu", version: "1.10.6", image: "img:1", layers: [["app"]], env: {}, applyWhen: "pull-request", oidc: { apply_role: "arn:aws:iam::111111111111:role/apply" } } as unknown as PipelineInput;
    expect(() => renderPipeline(alone)).toThrow("identity.plan.aws names none");
  });

  it("the review agent's instructions, unless the config names the file", () => {
    expect(notices({ review: { agent: true } })).toEqual([
      "terragucci: the review agent's instructions are read from .chant/review.md; they were read from .terragucci/review.md, which still counts where .chant/review.md is missing; move the file, or set review.instructions to its path",
    ]);
    expect(notices({ review: { agent: true, instructions: ".terragucci/review.md" } })).toEqual([]);
  });

  it("the wave's label in messages", () => {
    expect(notices({ notify: { slack: "SLACK_WEBHOOK_URL" } })).toEqual([
      "terragucci: a message names a wave as 'wave {k} ({name}) of {spec}'; it said 'wave {k}', so a filter on that text has to change",
    ]);
  });

  it("the guard, while its hook is in the local settings file", () => {
    const hook = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node .git/terragucci/guard/guard.mjs hook" }] }] } });
    const old = write(tmp(), { ".claude/settings.local.json": hook });
    expect(notices({}, old)).toEqual([
      "terragucci: a command the agent guard refuses exits 1; it exited 3, which now says a run waits for an approval and nothing else. Install the guard again to write the new code",
      "terragucci: the agent guard writes its hook in .claude/settings.json, a file to commit; it wrote it in .claude/settings.local.json, on this checkout alone, and a hook there still guards it",
    ]);
  });

  it("a control repo says each notice once, whichever projects it is for", () => {
    const got = notices({ defaults: { drift: "0 6 * * *" }, projects: { "github.com/a/x": {}, "github.com/a/y": {}, "github.com/a/z": { respond: { drift: "off" } } } });
    expect(got.filter((n) => n.includes("respond.drift"))).toHaveLength(1);
  });
});
