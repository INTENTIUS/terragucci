/** `config check` and `init` make one check of a repo's settings (src/settings-check.ts): what one refuses, the other refuses in the same words. */
import { existsSync } from "node:fs";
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
