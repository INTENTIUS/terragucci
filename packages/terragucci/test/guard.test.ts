import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRepo } from "../src/config";
import { agentGuardSettings, CLAUDE_SETTINGS_SHARED as CLAUDE_SETTINGS, withAgentGuardHook } from "@intentius/chant/agent-guard";
import { checkGuard, GUARD_BINARIES, writeGuard } from "../src/guard";
import { backend, git, tmp, write } from "./helpers";

/** A repo with two pipeline roots and a directory that is not one, and the guard written into it with stand-ins for the real binaries. */
function guarded() {
  const repo = write(tmp(), { "envs/dev/app/main.tf": backend("dev/app"), "envs/prod/app/main.tf": backend("prod/app"), "modules/net/main.tf": 'variable "cidr" {}\n', "README.md": "x\n" });
  git(repo, "init", "-q", "-b", "main");
  const real = tmp();
  const log = join(real, "calls.log");
  for (const b of GUARD_BINARIES) {
    writeFileSync(join(real, b), `#!/bin/sh\necho "${b} $*" >> ${JSON.stringify(log)}\nexit 0\n`);
    chmodSync(join(real, b), 0o755);
  }
  const g = writeGuard({ repo, settings: resolveRepo({}) });
  const run = (bin: string, args: string[], cwd = repo) => {
    const r = spawnSync(join(g.bin, bin), args, { cwd, encoding: "utf-8", env: { ...process.env, PATH: `${g.bin}:${real}:${process.env.PATH ?? ""}` } });
    return { status: r.status, stderr: r.stderr, ran: existsSync(log) ? readFileSync(log, "utf-8") : "" };
  };
  const hook = (command: string, cwd = repo) => {
    const r = spawnSync(process.execPath, [g.script, "hook"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd }), encoding: "utf-8" });
    return { status: r.status, stderr: r.stderr };
  };
  return { repo, g, run, hook, log };
}

describe("terragucci guard: the wrappers", () => {
  it("writes the wrappers and the script as files to commit, guarding the pipeline's roots", () => {
    const { repo, g } = guarded();
    expect(g.roots).toEqual(["envs/dev/app", "envs/prod/app"]);
    expect(g.script).toBe(join(repo, ".claude/hooks/terragucci-guard.mjs"));
    expect(g.bin).toBe(join(repo, ".terragucci/agent-bin"));
    for (const b of GUARD_BINARIES) expect(existsSync(join(g.bin, b))).toBe(true);
    expect(g.path).toBe(`export PATH="${g.bin}:$PATH"`);
    expect(g.commit).toEqual([".claude/hooks/terragucci-guard.mjs", ".claude/settings.json", ".terragucci/agent-bin"]);
    // Nothing in them names this machine.
    for (const f of [g.script, g.hook!, join(g.bin, "tofu")]) expect(readFileSync(f, "utf-8")).not.toContain(repo);
  });

  it("refuses apply, destroy and -auto-approve in a pipeline root, naming propose, and runs nothing", () => {
    const { repo, run } = guarded();
    const root = join(repo, "envs/prod/app");
    for (const args of [["apply"], ["destroy"], ["apply", "-auto-approve"], ["plan", "-auto-approve"], ["import", "aws_s3_bucket.b", "b"], ["state", "rm", "aws_s3_bucket.b"], ["state", "mv", "a", "b"], ["state", "push", "x.tfstate"]]) {
      const r = run("tofu", args, root);
      // exit.guard: a refused command is a command that failed; 3 is a run that waits for an approval.
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr).toContain("terragucci guard: tofu");
      expect(r.stderr).toContain("in envs/prod/app, a root of this repo's pipeline");
      expect(r.stderr).toContain("the propose tool of terragucci mcp --propose");
    }
    expect(run("terraform", ["-chdir=envs/dev/app", "apply"]).status).not.toBe(0);
    expect(run("tofu", ["-chdir", "envs/dev/app", "destroy"]).status).not.toBe(0);
    expect(run("tofu", ["apply"], root).ran).toBe("");
  });

  it("passes init, validate, fmt, plan and state reads through to the real binary in a root", () => {
    const { repo, run } = guarded();
    const root = join(repo, "envs/prod/app");
    for (const args of [["init"], ["validate"], ["fmt", "-check"], ["plan", "-out=tfplan"], ["state", "list"], ["show", "-json"]]) expect(run("tofu", args, root).status, args.join(" ")).toBe(0);
    expect(run("tofu", ["version"], root).ran).toBe(["tofu init", "tofu validate", "tofu fmt -check", "tofu plan -out=tfplan", "tofu state list", "tofu show -json", "tofu version", ""].join("\n"));
  });

  it("passes every command through outside the pipeline's roots", () => {
    const { repo, run } = guarded();
    for (const cwd of [repo, join(repo, "modules/net"), tmp()]) {
      expect(run("tofu", ["apply", "-auto-approve"], cwd).status, cwd).toBe(0);
      expect(run("terraform", ["destroy"], cwd).status, cwd).toBe(0);
    }
    expect(run("tofu", ["version"]).ran.split("\n").filter(Boolean)).toHaveLength(7);
  });

  it("refuses terragrunt's --all and run-all apply from a directory that holds a root, and its plan", () => {
    const { repo, run } = guarded();
    expect(run("terragrunt", ["run", "--all", "apply"], join(repo, "envs")).status).not.toBe(0);
    expect(run("terragrunt", ["run-all", "destroy"]).status).not.toBe(0);
    expect(run("terragrunt", ["apply"], join(repo, "envs/dev/app")).status).not.toBe(0);
    expect(run("terragrunt", ["run", "--all", "plan"], join(repo, "envs")).status).toBe(0);
    // Without --all, terragrunt applies the directory it runs in, which is no root here.
    expect(run("terragrunt", ["apply"], join(repo, "envs")).status).toBe(0);
  });
});

describe("terragucci guard: the hook", () => {
  it("writes a PreToolUse hook into Claude Code's shared settings, and keeps the rest of the file", () => {
    const { repo } = guarded();
    const settings = JSON.parse(readFileSync(join(repo, CLAUDE_SETTINGS), "utf-8"));
    expect(settings.hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/terragucci-guard.mjs" hook' }] }]);
    writeFileSync(join(repo, CLAUDE_SETTINGS), JSON.stringify({ ...settings, permissions: { allow: ["Bash(ls)"] } }));
    writeGuard({ repo, settings: resolveRepo({}) });
    const again = JSON.parse(readFileSync(join(repo, CLAUDE_SETTINGS), "utf-8"));
    expect(again.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(again.hooks.PreToolUse).toHaveLength(1);
  });

  it("blocks the same commands in the agent's Bash tool with exit 2, following cd and sh -c", () => {
    const { repo, hook } = guarded();
    for (const [command, cwd] of [
      ["cd envs/prod/app && tofu apply", repo],
      ["tofu -chdir=envs/dev/app destroy", repo],
      ["AWS_PROFILE=prod terraform apply -auto-approve", join(repo, "envs/prod/app")],
      ["bash -c 'cd envs/dev/app; tofu apply'", repo],
      ["/usr/local/bin/tofu state rm aws_s3_bucket.b", join(repo, "envs/dev/app")],
      ["npx terragucci approve wave-1 --plan sha256:abc", repo],
      ["npx --no-install terragucci approve wave-1 --plan sha256:abc", repo],
      ["npx -y @intentius/terragucci override envs/prod/app --rule r --reason x", repo],
      ["npx @intentius/terragucci@0.4.35 pr-merge --pr 7 --sha abc", repo],
      ["terragucci apply --wave 1 --layers envs/prod/app", repo],
      ["terragucci stage tf-apply --wave 1 --layers envs/prod/app", repo],
      ["npx terragucci rollout net --mode apply", repo],
    ] as const) {
      const r = hook(command, cwd);
      expect(r.status, command).toBe(2);
      expect(r.stderr).toContain("propose");
    }
  });

  it("refuses state unlock and control reconcile --apply, and each by its earlier name", () => {
    const { hook } = guarded();
    for (const command of ["terragucci state unlock envs/prod/app", "terragucci unlock-state envs/prod/app", "terragucci control reconcile --apply", "terragucci reconcile --mode apply"]) expect(hook(command).status, command).toBe(2);
    for (const command of ["terragucci state export envs/prod/app", "terragucci control reconcile", "terragucci control list"]) expect(hook(command).status, command).toBe(0);
  });

  it("answers guard check with the hook's rule", () => {
    const { repo } = guarded();
    const at = (line: string, cwd = repo) => checkGuard({ repo, settings: resolveRepo({}), cwd }, line);
    expect(at("cd envs/prod/app && tofu apply")).toMatchObject({ what: "tofu apply", where: "envs/prod/app" });
    expect(at("tofu apply", join(repo, "envs/dev/app"))?.message).toContain("in envs/dev/app, a root of this repo's pipeline");
    expect(at("terragucci rollout net --apply")?.what).toBe("terragucci rollout --apply");
    expect(at("tofu apply")).toBeUndefined();
    expect(at("tofu -chdir=envs/prod/app plan")).toBeUndefined();
  });

  it("keeps a guard of this checkout alone with --dir, its hook in the local settings", () => {
    const { repo } = guarded();
    const g = writeGuard({ repo, settings: resolveRepo({}), dir: ".git/terragucci/guard" });
    expect(g.script).toBe(join(repo, ".git/terragucci/guard/guard.mjs"));
    expect(g.hook).toBe(join(repo, ".claude/settings.local.json"));
    expect(g.commit).toBeUndefined();
    // Claude Code reads both files, so both count as a guarded checkout.
    expect(agentGuardSettings(repo, "terragucci")).toEqual([".claude/settings.json", ".claude/settings.local.json"]);
  });

  it("refuses rollout --apply as it refuses --mode apply, and lets the dry run through", () => {
    const { hook } = guarded();
    for (const command of ["terragucci rollout net --apply", "npx terragucci rollout net 1.4.0 --apply --from 1.3.0", "terragucci rollout --apply net", "terragucci rollout net --apply=true", "bash -c 'terragucci rollout net --apply'", "terragucci rollout net '--apply'", "terragucci rollout net --apply;ls"]) {
      const r = hook(command);
      expect(r.status, command).toBe(2);
      expect(r.stderr).toContain("terragucci guard: terragucci rollout --apply is refused");
    }
    for (const command of ["terragucci rollout net --mode apply", "terragucci rollout net --mode=apply", "terragucci respond rollout --mode apply"]) {
      expect(hook(command).stderr, command).toContain("--mode apply is refused");
    }
    for (const command of ["terragucci rollout net 1.4.0", "terragucci rollout net --mode dry-run", "git apply x.patch", "echo --apply", "other --apply"]) expect(hook(command).status, command).toBe(0);
  });

  it("lets plans, reads and everything outside the repo's roots through", () => {
    const { repo, g, hook } = guarded();
    for (const [command, cwd] of [
      ["cd envs/prod/app && tofu init && tofu plan -out=p", repo],
      ["tofu apply", repo],
      ["tofu apply -auto-approve", tmp()],
      ["git commit -m 'apply the fix'", repo],
      ["echo apply", join(repo, "envs/prod/app")],
      ["npx terragucci plan --json", repo],
    ] as const) expect(hook(command, cwd).status, command).toBe(0);
    expect(spawnSync(process.execPath, [g.script, "hook"], { input: "not json", encoding: "utf-8" }).status).toBe(0);
  });

  it("refuses to rewrite a settings file that is not JSON", () => {
    expect(() => withAgentGuardHook("{ nope", "x", CLAUDE_SETTINGS)).toThrow(/is not JSON/);
    expect(JSON.parse(withAgentGuardHook(undefined, "x", CLAUDE_SETTINGS)).hooks.PreToolUse[0].hooks[0].command).toBe("x");
  });
});
