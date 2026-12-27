/**
 * `terragucci guard install`: a guard that keeps a coding agent in a checkout
 * from applying a root the pipeline owns, and `terragucci guard check`, which
 * says whether it lets a command line run.
 *
 * The guard itself is chant's `installAgentGuard` (@intentius/chant/agent-guard);
 * this file holds terragucci's words and rules and maps the pipeline's roots
 * onto it. It writes files to commit, so every checkout is guarded:
 * - `.claude/hooks/terragucci-guard.mjs`, one Node script holding the rule and
 *   the roots;
 * - `.terragucci/agent-bin/<binary>` for tofu, terraform, terragrunt and choudoufu, each a
 *   wrapper that runs the script, for the agent's shell to put ahead of the
 *   real binary on PATH. The wrapper refuses `apply`, `destroy`, `import`,
 *   `taint`, `untaint`, `force-unlock`, `state rm|mv|push|replace-provider`
 *   and `-auto-approve` in a root of the pipeline (for Terragrunt's `--all`
 *   and `run-all`, in a directory that holds one), and runs the next binary of
 *   that name on PATH for everything else;
 * - a PreToolUse hook in `.claude/settings.json`, which Claude Code reads. It
 *   refuses the same commands in the agent's Bash tool, and the terragucci
 *   commands that approve, apply, deploy, override or merge anywhere
 *   (`apply`, `approve`, `override`, `state unlock`, `pr-merge`, `promote`,
 *   `rollback`, `--mode apply`, and `--apply` on `rollout` and `control
 *   reconcile`).
 *
 * With `--dir` the script, the wrappers and the hook are this checkout's
 * alone: the hook goes in `.claude/settings.local.json`, listed in
 * `.git/info/exclude`. Claude Code reads both files, so a hook an earlier
 * release wrote there still guards.
 *
 * Each refusal names `propose` on `terragucci mcp --propose` as the way to get
 * the change applied: a pull request, planned by the pipeline, approved by a
 * person.
 *
 * The guard is a speed bump. An agent that calls the real binary by its path,
 * through a script, or with credentials of its own gets past it; the control
 * is a plan role that cannot write, per-environment state roles and approvals
 * bound to the plan digest. The roots are written into the script when the
 * guard is written, so it is written again after the roots change.
 */
import { relative, resolve } from "node:path";
import { agentGuard, installAgentGuard, type AgentGuardEngine, type AgentGuardSpec, type AgentGuardVerdict } from "@intentius/chant/agent-guard";
import { ConfigError, type ResolvedSettings } from "./config";
import { findRoots } from "./detect";
import { detectShape } from "./shape";
import { walkUnits } from "./terragrunt";
import { rootPath } from "./root-config";

/** The binaries the guard wraps. */
export const GUARD_BINARIES = ["tofu", "terraform", "terragrunt", "choudoufu"] as const;

const engine: AgentGuardEngine = {
  refuse: ["apply", "destroy", "import", "taint", "untaint", "force-unlock"],
  refuseSub: { state: ["rm", "mv", "push", "replace-provider"] },
  refuseFlags: ["-auto-approve", "-terragrunt-auto-approve"],
  dirFlags: ["-chdir", "-working-dir", "-terragrunt-working-dir"],
};

/** terragucci's words and rules for chant's agent guard. */
export const GUARD_SPEC: AgentGuardSpec = {
  words: {
    product: "terragucci",
    refusal:
      "{what} is refused{where}. Propose the change instead: commit it to a branch and call the propose tool of terragucci mcp --propose, which pushes the branch and opens a pull request. The pipeline plans it, and a person approves its apply. init, validate, fmt and plan still run here.",
    where: " in {root}, a root of this repo's pipeline",
  },
  rules: {
    engines: {
      tofu: engine,
      terraform: engine,
      terragrunt: {
        ...engine,
        allFlags: ["--all", "-a"],
        prefixes: [{ words: ["run-all"], all: true }, { words: ["stack", "run"], all: true }, { words: ["run"] }],
      },
      choudoufu: engine,
    },
    product: {
      // `stage tf-apply` and `unlock-state` are earlier names the CLI still reads.
      commands: [["apply"], ["stage", "tf-apply"], ["approve"], ["override"], ["state", "unlock"], ["unlock-state"], ["pr-merge"], ["promote"], ["rollback"]],
      flagValues: [["--mode", "apply"]],
      flags: [["rollout", "--apply"], ["control", "reconcile", "--apply"]],
    },
  },
};

/** The pipeline's roots as the guard counts them: Terragrunt's units in a Terragrunt repo, the roots everywhere else. */
export function guardRoots(repo: string, settings: ResolvedSettings): string[] {
  const shape = detectShape(repo, settings);
  return shape.kind === "terragrunt" ? walkUnits(repo, settings.terragrunt?.exclude).map((u) => u.path) : findRoots(repo, settings.roots);
}

/** The roots relative to the repo, as chant's guard takes them. */
const relativeRoots = (repo: string, roots: string[]): string[] => roots.map((x) => relative(repo, rootPath(repo, x)) || ".");

/** `guard check`: what the guard refuses of a command line run in `cwd`, or undefined when it lets the line run. */
export function checkGuard(o: { repo: string; settings: ResolvedSettings; cwd: string }, line: string): AgentGuardVerdict | undefined {
  const repo = resolve(o.repo);
  return agentGuard(GUARD_SPEC, { repo, roots: relativeRoots(repo, guardRoots(repo, o.settings)) }).checkCommand(line, o.cwd);
}

export interface GuardOptions {
  /** The checkout's top directory. */
  repo: string;
  settings: ResolvedSettings;
  /** Write the guard for this checkout alone, in this directory, with the hook in `.claude/settings.local.json`. */
  dir?: string;
  /** Leave Claude Code's settings alone. */
  noHook?: boolean;
}

export interface GuardResult {
  /** The files to commit; absent for a guard of this checkout alone. */
  commit?: string[];
  bin: string;
  script: string;
  roots: string[];
  /** The settings file the hook was written to, when it was. */
  hook?: string;
  /** The line the agent's shell runs to put the wrappers ahead of the binaries. */
  path: string;
}

/** Write the guard: the script, the wrappers, and the hook. */
export function writeGuard(o: GuardOptions): GuardResult {
  const repo = resolve(o.repo);
  const roots = guardRoots(repo, o.settings);
  const r = installAgentGuard({
    ...GUARD_SPEC,
    repo,
    ...(o.dir ? { install: "local", dir: o.dir } : { install: "project" }),
    roots: relativeRoots(repo, roots),
    ...(o.noHook ? { noHook: true } : {}),
    fail: (m) => new ConfigError(m),
  });
  return { bin: r.bin, script: r.script, roots, ...(r.hook ? { hook: r.hook } : {}), path: r.path, ...(o.dir ? {} : { commit: r.written.filter((f) => !f.startsWith(".terragucci/")).concat(".terragucci/agent-bin") }) };
}

/** What `terragucci guard install` prints. */
export function describeGuard(r: GuardResult): string {
  return [
    `terragucci guard install: wrote ${GUARD_BINARIES.join(", ")} wrappers to ${r.bin}, guarding ${r.roots.length} root${r.roots.length === 1 ? "" : "s"}.`,
    `In the agent's shell, put them ahead of the binaries:`,
    `  ${r.path}`,
    r.hook ? `Claude Code's hook is in ${r.hook}: it refuses the same commands in the agent's Bash tool.` : `No hook was written (--no-hook).`,
    ...(r.commit ? [`Commit ${r.commit.join(", ")}, so every checkout is guarded.`] : []),
    `The guard is a speed bump, not the control: the agent's credentials are. Run terragucci guard install again after the roots change.`,
  ].join("\n");
}
