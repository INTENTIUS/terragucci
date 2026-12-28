/** The apply identities' trust: the notice `init`, `ci` and `config check` print until `identity.apply_trust` confirms it, and the two keys. */
import { describe, expect, it } from "vitest";
import type { PrApprovalResult, PrApproverFilter, PrForge } from "@intentius/chant/pr-forge";
import { checkApplyRequires } from "../src/apply-requires";
import { validateConfig } from "../src/config";
import { approvedBy } from "../src/review";
import { cli } from "./cli-run";
import { git, tmp, write } from "./helpers";

const TF = 'terraform {\n  backend "s3" {\n    bucket = "b"\n    region = "us-east-1"\n  }\n}\nresource "terraform_data" "x" {}\n';
const PLAN = "arn:aws:iam::111122223333:role/plan";
const APPLY = "arn:aws:iam::111122223333:role/apply";
const COPY = "arn:aws:iam::111122223333:role/copies";

const repo = (forge: string, identity: string, more = ""): string => {
  const dir = write(tmp(), { "terragucci.yml": `forge: ${forge}\nidentity:\n  plan_role: ${PLAN}\n  apply_role: ${APPLY}\n${identity}${more}`, "app/main.tf": TF });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", `https://${forge === "gitlab" ? "gitlab.com" : "github.com"}/acme/infra.git`);
  return dir;
};

const COMMANDS: Record<string, string[]> = { init: ["init", "--no-bucket-check"], ci: ["ci"], "config check": ["config", "check"] };

describe.each(Object.entries(COMMANDS))("%s", (_name, argv) => {
  it("prints the key and the exact trust of the apply role until the config confirms it", async () => {
    const r = await cli(repo("github", ""), argv);
    const text = `${r.out}\n${r.err}`;
    expect(r.code, text).toBe(0);
    expect(text).toContain("identity.apply_trust");
    expect(text).toContain(APPLY);
    expect(text).toContain('"token.actions.githubusercontent.com:sub": "repo:acme/infra:environment:terragucci-apply"');
  });

  it("is quiet once the config says separate", async () => {
    const r = await cli(repo("github", "  apply_trust: separate\n"), argv);
    expect(r.code, r.err).toBe(0);
    expect(`${r.out}\n${r.err}`).not.toContain("identity.apply_trust");
  });

  it("names GitLab's apply audience, which its subject cannot stand in for", async () => {
    const r = await cli(repo("gitlab", ""), argv);
    expect(r.code, r.err).toBe(0);
    expect(`${r.out}\n${r.err}`).toContain('"gitlab.com:aud": "sts.amazonaws.com/apply"');
  });
});

describe("the notice", () => {
  it("is applyTrust in init's envelope, whose stdout stays one JSON object", async () => {
    const r = await cli(repo("github", ""), ["init", "--no-bucket-check", "--dry-run", "--json"]);
    const { results } = JSON.parse(r.out) as { results: { applyTrust?: string; movedDefaults?: string[] } };
    expect(results.applyTrust).toContain("identity.apply_trust");
    expect((results.movedDefaults ?? []).join("\n")).not.toContain("identity.apply_trust");
  });

  it("is left out of ci --check, which writes nothing", async () => {
    const dir = repo("github", "");
    expect((await cli(dir, ["ci"])).code).toBe(0);
    const r = await cli(dir, ["ci", "--check"]);
    expect(r.code, r.err).toBe(0);
    expect(r.err).not.toContain("identity.apply_trust");
  });

  it.each([
    ["github", "", "Create the GitHub environment terragucci-apply"],
    ["gitlab", "", "Scope it to the environment terragucci-apply"],
    ["gitlab", "environments: { dev: { roots: [dev] }, prod: { roots: [app] } }\npromotion: [dev, prod]\n", "Scope it to the environment prod-apply"],
    ["forgejo", "", "a repository secret, which the workflow of any branch pushed to this repository can read"],
  ])("on %s names the token that starts a machine, with no cloud identity in the config %s", async (forge, more, step) => {
    const config = `forge: ${forge}\n${more}apply:\n  runtime: { on: fly, secrets: [FLY_API_TOKEN, CHANT_GIT_TOKEN] }\n`;
    const dir = write(tmp(), { "terragucci.yml": config, "app/main.tf": TF });
    git(dir, "init", "-q", "-b", "main");
    const r = await cli(dir, ["config", "check"]);
    expect(`${r.out}\n${r.err}`).toContain("FLY_API_TOKEN starts the machine that applies.");
    expect(`${r.out}\n${r.err}`).toContain(step);
    write(dir, { "terragucci.yml": `${config}identity: { apply_trust: separate }\n` });
    const done = await cli(dir, ["config", "check"]);
    expect(done.code, done.err).toBe(0);
    expect(`${done.out}\n${done.err}`).not.toContain("starts the machine that applies.");
  });

  it("apply_trust with no identity and no token that starts a machine is refused", async () => {
    const dir = write(tmp(), { "terragucci.yml": "forge: github\nidentity: { apply_trust: separate }\n", "app/main.tf": TF });
    const r = await cli(dir, ["config", "check"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("must set plan_role and apply_role (AWS), gcp, azure, or several");
  });

  it("is left out of a repo whose jobs take no cloud identity", async () => {
    const dir = write(tmp(), { "terragucci.yml": "forge: github\n", "app/main.tf": TF });
    git(dir, "init", "-q", "-b", "main");
    const r = await cli(dir, ["config", "check"]);
    expect(`${r.out}\n${r.err}`).not.toContain("identity.apply_trust");
  });
});

describe("the keys", () => {
  const identity = (more: object) => () => validateConfig({ identity: { plan_role: PLAN, apply_role: APPLY, ...more } }, "terragucci.yml");
  it("take chant's word, and an identity per cloud that neither a plan nor an apply takes", () => {
    expect(identity({ apply_trust: "separate", ephemeral: { aws: COPY } })).not.toThrow();
    expect(identity({ apply_trust: "yes" })).toThrow(/apply_trust must be separate/);
    expect(identity({ ephemeral: { aws: APPLY } })).toThrow(/a copy runs a pull request's code, so give it one of its own/);
    expect(identity({ ephemeral: { gcp: "copies@p.iam.gserviceaccount.com" } })).toThrow(/ephemeral\.gcp needs /);
    expect(identity({ ephemeral: { oracle: "x" } })).toThrow(/ephemeral\.oracle is not a cloud/);
  });
});

describe("whose approval counts", () => {
  /** A forge that records the filter it was asked with, and says alice wrote the change. */
  const forge = (authors: string[]) => {
    const asked: (PrApproverFilter | undefined)[] = [];
    const client = {
      kind: "github",
      authors: async () => authors,
      prApproved: async (_n: number, _h: string, f?: PrApproverFilter): Promise<PrApprovalResult> => {
        asked.push(f);
        return { passed: true, reason: "approved", approvers: ["dave"], excluded: [] };
      },
    } as unknown as PrForge;
    return { client, asked };
  };
  const logins = (f: PrApproverFilter | undefined): string[] => (f?.exclude ?? []).map((e) => (typeof e === "string" ? e : e.login));
  const involved = { people: [], notes: [] };

  it("a review leaves out the change's authors, and asks for the forge's own rule on write access", async () => {
    const { client, asked } = forge(["alice"]);
    const r = await approvedBy(client, { number: 7, head: "a".repeat(40) } as Parameters<typeof approvedBy>[1], involved);
    expect(r.by).toEqual(["dave"]);
    expect(logins(asked[0])).toContain("alice");
    expect(asked[0]!.forgeRule).toBe(true);
  });

  it("apply.requires leaves out the authors and whoever terragucci's own list names", async () => {
    const { client, asked } = forge(["alice"]);
    const out = await checkApplyRequires(client, 7, "a".repeat(40), { requires: ["approved"], approvers: async () => ({ exclude: [{ login: "acme-agent", reason: "the agent's account" }] }) });
    expect(out.find((o) => o.name === "approved")!.passed).toBe(true);
    expect(logins(asked[0])).toEqual(expect.arrayContaining(["alice", "acme-agent"]));
    expect(asked[0]!.forgeRule).toBe(true);
  });
});
