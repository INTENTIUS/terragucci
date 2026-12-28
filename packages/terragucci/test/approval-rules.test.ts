import { afterEach, describe, expect, it, vi } from "vitest";
import { quorumRuleProgress, quorumRulesFor, type GateQuorumRule } from "@intentius/chant/gate-decision";
import { applyWave, reviewerPrincipal } from "../src/apply";
import { quorumOf, reportRuleLine, ruleAsks, rulesNeedProof, rulesReport, ruleReport } from "../src/approval";
import { validateConfig } from "../src/config";
import { gateSealPayload } from "../src/seal";
import { T, approve, pending, setup } from "./apply-helpers";
import { gateSigners, signerLine, sshsig, sshKey } from "./sshsig";

const prod = { roots: ["envs/prod/**"], count: 2, roles: ["platform"], not_author: true };
const staging = { roots: ["envs/staging/**"], roles: ["platform", "app-leads"] };

describe("approval_rules in the config", () => {
  it("takes rules with roots and count, roles or not_author under sealed and pr-review", () => {
    expect(() => validateConfig({ approval: "sealed", approval_rules: [prod, staging] }, "t")).not.toThrow();
    expect(() => validateConfig({ approval: { mode: "pr-review" }, approval_rules: [prod] }, "t")).not.toThrow();
    // A count alone proves no name, so ledger takes it.
    expect(() => validateConfig({ approval_rules: [{ roots: ["envs/prod/**"], count: 2 }] }, "t")).not.toThrow();
  });
});

describe("approval_rules as chant's quorum rules", () => {
  it("maps roots to targets and not_author to notAuthor, with a count of 1 when unset", () => {
    expect(quorumOf([prod, staging])).toEqual([
      { targets: ["envs/prod/**"], count: 2, roles: ["platform"], notAuthor: true },
      { targets: ["envs/staging/**"], count: 1, roles: ["platform", "app-leads"], notAuthor: true },
    ]);
    expect(quorumOf([{ ...staging, not_author: false }])).toEqual([{ targets: ["envs/staging/**"], count: 1, roles: ["platform", "app-leads"] }]);
  });

  it("a wave takes every rule a root of it matches", () => {
    const rules = quorumOf([prod, staging]);
    expect(quorumRulesFor(rules, ["envs/prod/app", "envs/staging/app"])).toEqual(rules);
    expect(quorumRulesFor(rules, ["envs/dev/app"])).toEqual([]);
  });

  it("keeps a rule's progress in the report's terms, and says what it asks for", () => {
    const [rule] = quorumOf([prod]);
    const p = ruleReport(quorumRuleProgress(rule as GateQuorumRule, [{ who: "alice", at: T(1), judged: { proven: true, roles: ["platform"], author: false } }]));
    expect(p).toEqual({ roots: ["envs/prod/**"], count: 2, roles: ["platform"], not_author: true, approvers: ["alice"], met: false });
    expect(reportRuleLine(p)).toBe("envs/prod/**: 1 of 2 approvals (alice), needs 1 more from platform, one of them not the author");
    expect(ruleAsks(p)).toBe("2 approvals, from platform, one of them not the author");
  });
});

describe("all and any groups", () => {
  const two = { roots: ["envs/prod/**"], count: 2, not_author: false };
  const lead = { roots: ["envs/prod/**"], roles: ["release-manager"], not_author: false };
  const group = { name: "fast-path", any: [two, lead] };

  it("the config takes them nested up to three deep, and holds each rule to its checks", () => {
    expect(() => validateConfig({ approval: "sealed", approval_rules: [group, { all: [staging, { any: [prod] }] }] }, "t")).not.toThrow();
    expect(() => validateConfig({ approval_rules: [group] }, "t")).not.toThrow();
    expect(() => validateConfig({ approval: "ledger", approval_rules: [group] }, "t")).toThrow(/approval_rules\[0\]\.any\[1\]: approval: ledger does not prove/);
    expect(() => validateConfig({ approval: "sealed", approval_rules: [{ all: [two], any: [lead] }] }, "t")).toThrow(/names both all and any/);
    expect(() => validateConfig({ approval: "sealed", approval_rules: [{ any: [] }] }, "t")).toThrow(/approval_rules\[0\]\.any must be a list of rules or groups/);
    expect(() => validateConfig({ approval: "sealed", approval_rules: [{ any: [{ count: 2 }] }] }, "t")).toThrow(/approval_rules\[0\]\.any\[0\]\.roots must be a list of root globs/);
    expect(() => validateConfig({ approval: "sealed", approval_rules: [{ all: [{ all: [{ all: [{ all: [two] }] }] }] }] }, "t")).toThrow(/nests groups deeper than 3/);
  });

  it("are chant's groups, and a wave takes the rules in them its roots match", () => {
    const nodes = quorumOf([group]);
    expect(nodes).toEqual([{ name: "fast-path", any: [{ targets: ["envs/prod/**"], count: 2 }, { targets: ["envs/prod/**"], count: 1, roles: ["release-manager"] }] }]);
    expect(rulesNeedProof([group])).toBe(true);
    expect(rulesNeedProof([{ any: [two] }])).toBe(false);
    expect(rulesNeedProof([{ any: [{ ...two, not_author: true }] }])).toBe(true);
    expect(rulesReport(nodes, ["envs/dev/app"])).toEqual([]);
    const report = rulesReport(quorumOf([staging, group, { all: [{ any: [two] }] }]), ["envs/prod/app"]);
    expect(report.map((r) => r.group)).toEqual(["any fast-path", "any fast-path", "all 2 > any 1"]);
    expect(ruleAsks(report[1]!)).toBe("1 approval, from release-manager (in any fast-path)");
    expect(reportRuleLine(report[0]!)).toBe("envs/prod/**: 0 of 2 approvals, needs 2 more (in any fast-path)");
  });
});

describe("a reviewer's principal", () => {
  it("is the forge principal chant names, from the job's forge and host", () => {
    expect(reviewerPrincipal({})("Alice")).toBe("github:alice");
    expect(reviewerPrincipal({ GITHUB_SERVER_URL: "https://ghe.acme.com" })("alice")).toBe("github@ghe.acme.com:alice");
    expect(reviewerPrincipal({ GITLAB_CI: "true", CI_SERVER_HOST: "gitlab.com" })("bob")).toBe("gitlab:bob");
    expect(reviewerPrincipal({ GITLAB_CI: "true", CI_SERVER_HOST: "gitlab.acme.com" })("bob")).toBe("gitlab@gitlab.acme.com:bob");
    expect(reviewerPrincipal({ GITEA_ACTIONS: "true", GITHUB_SERVER_URL: "https://code.acme.com:3000" })("carol")).toBe("forgejo@code.acme.com:3000:carol");
  });
});

describe("a wave under approval_rules", () => {
  afterEach(() => vi.restoreAllMocks());
  const alice = sshKey();
  const bob = sshKey();
  const files = {
    "terragucci.yml": `approval: sealed\napproval_rules:\n  - roots: ["a"]\n    count: 2\n    roles: [platform]\n    not_author: false\n`,
    ".chant/allowed_signers": `${signerLine("alice", alice)}\n${signerLine("bob", bob)}\n`,
    ".chant/trust.json": JSON.stringify({ schema: 1, roles: { platform: ["alice", "bob"] } }),
  };
  const opts = (bin: string, now: number) => ({ wave: 1, layers: [["a"]], binary: bin, gate: "always" as const, env: {}, now: T(now) });
  const sealedBy = (who: "alice" | "bob", digest: string, at: number) => {
    const a = { version: 1, kind: "resolution", op: "tf-apply", gate: "wave-1", resolvedBy: who, timestamp: T(at), planDigest: digest };
    return { ...a, seal: { signer: who, key: "SHA256:test", signature: sshsig(who === "alice" ? alice : bob, gateSealPayload(a), "chant-gate") } };
  };
  const digestOf = (lines: string[]): string => /--plan (\S+)/.exec(lines.find((l) => /--plan /.test(l)) ?? "")?.[1] ?? "";

  it("waits after one approval, again after a second by the same person, and applies after one by a distinct listed approver", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const { work, origin, bin } = setup(files);
    expect(await applyWave(work, opts(bin, 0))).toBe(3);
    const digest = digestOf(lines);
    expect(digest).toMatch(/^jcs1-sha256:/);
    expect(lines.some((l) => l.includes("approval_rules: a: 0 of 2 approvals, needs 2 more from platform"))).toBe(true);

    approve(origin, sealedBy("alice", digest, 1));
    lines.length = 0;
    expect(await applyWave(work, opts(bin, 2))).toBe(3);
    expect(lines.some((l) => l.includes("are not met (a: 1 of 2 approvals (alice), needs 1 more from platform)"))).toBe(true);

    approve(origin, sealedBy("alice", digest, 3));
    lines.length = 0;
    expect(await applyWave(work, opts(bin, 4))).toBe(3);
    expect(lines.some((l) => l.includes("approval_rules at base: a: 1 of 2 approvals (alice), needs 1 more from platform"))).toBe(true);

    approve(origin, sealedBy("bob", digest, 5));
    lines.length = 0;
    expect(await applyWave(work, opts(bin, 6))).toBe(0);
    expect(lines.some((l) => l.includes("the approval rules at") && l.includes("are met by alice, bob"))).toBe(true);
  }, 90_000);

  it("applies once one rule of an any group is met", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const { work, origin, bin } = setup({
      ...files,
      "terragucci.yml": `approval: sealed\napproval_rules:\n  - name: fast-path\n    any:\n      - roots: ["a"]\n        count: 2\n        not_author: false\n      - roots: ["a"]\n        roles: [release-manager]\n        not_author: false\n`,
      ".chant/trust.json": JSON.stringify({ schema: 1, roles: { "release-manager": ["bob"] } }),
    });
    expect(await applyWave(work, opts(bin, 0))).toBe(3);
    const digest = digestOf(lines);
    expect(lines.some((l) => l.includes("needs 1 more from release-manager (in any fast-path)"))).toBe(true);
    approve(origin, sealedBy("alice", digest, 1));
    expect(await applyWave(work, opts(bin, 2))).toBe(3);
    approve(origin, sealedBy("bob", digest, 3));
    expect(await applyWave(work, opts(bin, 4))).toBe(0);
  });

  it("applies on the one approval an any group's role gives", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const { work, origin, bin } = setup({
      ...files,
      "terragucci.yml": `approval: sealed\napproval_rules:\n  - any:\n      - roots: ["a"]\n        count: 2\n      - roots: ["a"]\n        roles: [release-manager]\n        not_author: false\n`,
      ".chant/trust.json": JSON.stringify({ schema: 1, roles: { "release-manager": ["bob"] } }),
    });
    expect(await applyWave(work, opts(bin, 0))).toBe(3);
    approve(origin, sealedBy("bob", digestOf(lines), 1));
    expect(await applyWave(work, opts(bin, 2))).toBe(0);
  });

  it("a rule that says nothing about the author waits where the change's author cannot be read", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const { work, origin, bin } = setup({ ...files, "terragucci.yml": `approval: sealed\napproval_rules:\n  - roots: ["a"]\n    count: 1\n` });
    expect(await applyWave(work, opts(bin, 0))).toBe(3);
    approve(origin, sealedBy("bob", digestOf(lines), 1));
    expect(await applyWave(work, opts(bin, 2))).toBe(3);
    expect(lines.join("\n")).toContain("not the author");
  });
});
