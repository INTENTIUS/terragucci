/** `config check` and `init` make one check of a repo's settings (src/settings-check.ts): what one refuses, the other refuses in the same words. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli } from "./cli-run";
import { git, tmp, twoRootRepo, write } from "./helpers";

const ORIGIN = { github: "git@github.com:acme/infra.git", gitlab: "git@gitlab.com:acme/infra.git", forgejo: "https://codeberg.org/acme/infra.git" } as const;

/** A repo whose forge only its remote names. */
function repo(forge: keyof typeof ORIGIN, config: string): string {
  const dir = write(twoRootRepo(), { "terragucci.yml": config });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", ORIGIN[forge]);
  return dir;
}

const ENVIRONMENTS = 'environments: { a: { roots: [app] }, n: { roots: [network] } }\n';
const AGENT = "agent: { via: forge, token_env: AGENT_TOKEN, login: bot, drift: { command: run, key_secret: KEY } }\n";
const REFUSED: [string, keyof typeof ORIGIN, string, string][] = [
  ["apply.runtime with apply.resume", "github", "apply: { resume: 10, runtime: { on: fly } }\n", "config.apply.runtime: on GitHub and Forgejo the resume job applies"],
  ["apply.resume with environments", "github", `${ENVIRONMENTS}apply: { resume: 10 }\n`, "config.apply.resume: "],
  ["a hosted runner that must be started for the job", "gitlab", "runner: { apply: { require: ephemeral, labels: [saas-linux-small-amd64] } }\n", "config.runner.apply.require: ephemeral needs runners of your own"],
  ["plan locks", "gitlab", "locks: plan\n", "config.locks: plan is not supported on GitLab"],
  ["the drift agent", "gitlab", `drift: "0 6 * * *"\n${AGENT}`, "config.agent.drift runs on GitHub and Forgejo"],
  ["an auto merge with no token", "forgejo", "apply: { when: pull-request, merge: auto }\n", "config.apply.merge: auto on Forgejo needs apply.merge_token_env"],
  ["a schedule for merge request notes", "github", 'comments: "*/5 * * * *"\n', "config.comments: "],
];

describe("one check of the settings", () => {
  it.each(REFUSED)("refuses %s on %s from both commands, with the forge read from the remote", async (_, forge, config, why) => {
    const dir = repo(forge, config);
    const check = await cli(dir, ["config", "check"]);
    const init = await cli(dir, ["init", "--no-bucket-check"]);
    expect({ code: check.code, init: init.code }, check.out + init.out).toEqual({ code: 1, init: 1 });
    expect(check.err).toContain(why);
    expect(init.err).toContain(why);
    expect(existsSync(join(dir, "terragucci.components.json"))).toBe(false);
  });

  it("refuses it for a control repo's project, whose host names the forge", async () => {
    const dir = write(tmp(), { "terragucci.yml": 'defaults: { apply: { resume: 10, runtime: { on: fly } } }\nprojects:\n  "github.com/acme/infra": {}\n  "gitlab.com/acme/net": {}\n' });
    const r = await cli(dir, ["config", "check"]);
    expect(r.code, r.out).toBe(1);
    expect(r.err).toContain('projects["github.com/acme/infra"].apply.runtime: on GitHub and Forgejo the resume job');
    expect(r.err).not.toContain("gitlab.com/acme/net");
  });

  it("passes the same settings on a forge that takes them", async () => {
    const dir = repo("gitlab", `${ENVIRONMENTS}apply: { resume: 10 }\ncomments: "*/5 * * * *"\n`);
    expect((await cli(dir, ["config", "check"])).code).toBe(0);
    expect((await cli(dir, ["init", "--no-bucket-check", "--dry-run"])).code).toBe(0);
  });
});

describe("a setting no job reads", () => {
  const PLAN = "arn:aws:iam::111111111111:role/plan";
  const APPLY = "arn:aws:iam::111111111111:role/apply";
  const PROMOTE = "promote.approval is set and nothing reads it";
  const said = async (config: string, dir = repo("github", config)) => {
    const check = await cli(dir, ["config", "check"]);
    const json = JSON.parse((await cli(dir, ["config", "check", "--json"])).out);
    const init = await cli(dir, ["init", "--no-bucket-check"]);
    expect({ check: check.code, init: init.code }, check.err + init.err).toEqual({ check: 0, init: 0 });
    return { dir, check: check.err, warnings: ((json.results.warnings ?? []) as string[]).join("\n"), init: `${init.out}\n${init.err}` };
  };

  it.each([
    ["no promotion", "promote: { approval: pull-request }\n", "apply.when is merge"],
    ["apply.when: merge", `${ENVIRONMENTS}promotion: [n, a]\napply: { when: merge }\npromote: { approval: promotion }\n`, "apply.when is merge"],
    ["apply.when: pull-request", "apply: { when: pull-request }\npromote: { approval: per-wave }\n", "apply.when is pull-request"],
  ])("is named by config check and init: promote.approval with %s", async (_, config, when) => {
    const r = await said(config);
    for (const text of [r.check, r.warnings, r.init]) {
      expect(text).toContain(PROMOTE);
      expect(text).toContain(when);
    }
  });

  it("is quiet about promote.approval where a release reads it", async () => {
    const r = await said(`${ENVIRONMENTS}promotion: [n, a]\npromote: { approval: promotion }\n`);
    expect(r.check + r.init).not.toContain(PROMOTE);
  });

  it("is named by config check and init: the apply identity beside apply.runtime", async () => {
    const identity = `identity: { plan: { aws: "${PLAN}" }, apply: { aws: "${APPLY}" } }\n`;
    const r = await said(`${identity}apply: { runtime: { on: fly } }\n`);
    for (const text of [r.check, r.warnings, r.init]) expect(text).toContain("identity.apply.aws is set and no job takes it: with apply.runtime the machine applies with the identity its profile names under fly.profiles");
    expect(readFileSync(join(r.dir, ".github/workflows/terragucci.yml"), "utf-8")).not.toContain(APPLY);
    const jobs = await said(identity);
    expect(jobs.check + jobs.init).not.toContain("no job takes it");
  });
});
