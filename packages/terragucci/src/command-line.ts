/** A command line's words: the command, its flags and its arguments, read one way by the CLI (./cli.ts) and by the config lookup (./config-lookup.ts). */

/** The flags that take no value, on every command that has them. */
const SWITCHES: readonly string[] = [
  "force", "dry-run", "json", "terragrunt", "rest", "again", "poll", "no-cost", "check", "approval-status", "review", "commit", "stand-down", "publish", "no-open", "propose",
  "no-hook", "units", "self-hosted", "no-roots", "require-clouds", "pre-commit", "decide", "resume", "allow-skip", "checkout-release", "urgent", "apply", "plan-only",
  "no-bucket-check", "no-resume", "no-init", "lookup", "providers", "help",
];

export interface CommandLine {
  cmd: string;
  flags: Record<string, string | true>;
  args: string[];
  /** Where each of `args` stands in the line. */
  at: number[];
  /** Every value of a flag given more than once (--where), in order; `flags` keeps the last. */
  repeated: Record<string, string[]>;
}

export function parseLine(argv: readonly string[]): CommandLine {
  const flags: Record<string, string | true> = {};
  const args: string[] = [];
  const at: number[] = [];
  const repeated: Record<string, string[]> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq < 0 ? a.slice(2) : a.slice(2, eq);
      const next = argv[i + 1];
      if (eq >= 0) flags[k] = a.slice(eq + 1);
      else if (next !== undefined && !next.startsWith("--") && !SWITCHES.includes(k)) flags[k] = argv[++i]!;
      else flags[k] = true;
      if (typeof flags[k] === "string") (repeated[k] ??= []).push(flags[k] as string);
    } else {
      args.push(a);
      at.push(i);
    }
  }
  return { cmd: argv[0] ?? "", flags, args, at, repeated };
}

const BUCKET = ["bucket", "bucket-endpoint", "bucket-prefix"];
const STAGE = ["root", "project", "config", "out", "report-url", "layers", "canary", "binary", ...BUCKET, "bucket-url", "terragrunt", "base", "forge", "parallelism", "no-cost"];
const IDENTITIES = ["config", "project", "forge", "repo", "default-branch", "owner-id", "repo-id", "no-roots"];
const PIN = ["root", "dry-run", "mode", "config"];

/**
 * The flags each command takes, by its first word, or its first two where the
 * two together have flags of their own. A line chant reads itself is not here:
 * chant refuses the flags it does not know (`ownedByChant`), and `query` and
 * `audit <table>` go through its query parser.
 */
export const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  init: ["forge", "binary", "gate", "approval", "signer", "no-bucket-check", "force", "dry-run"],
  import: ["forge", "apply-when", "hostname", "organization", "environment", "repo", "force", "dry-run"],
  generate: ["check", "dry-run", "config"],
  estate: ["config", "out", "link-hours", ...BUCKET],
  // `--since` is on an earlier `audit --check --since` line, which is read as `audit record`; the record always holds every entry.
  "audit record": ["check", "config", "out", "link-hours", "since", ...BUCKET],
  apply: ["wave", "layers", "canary", "binary", "gate", "approval", "config", "parallelism", "terragrunt", "rest", "base", "shares", "share", "decided", "branches", "branch", "groups", "group", "on-held", "stand-down", "after"],
  plan: STAGE,
  drift: STAGE,
  "check-root": ["binary", "config", "base"],
  "check-sources": ["units", "config", "base"],
  "check-job": ["forge", "environment", "branches", "forge-environment", "runner-tags", "self-hosted"],
  "check-runner": [],
  "check-pins": ["config", "base"],
  "check-mirror": ["config", "platform"],
  "check-policy": ["config", "base"],
  image: ["out", "from", "binary", "platform", "config"],
  registry: ["out", "origin", "config"],
  atmos: [],
  terramate: [],
  "auth-provider": [],
  binary: ["binary", "config"],
  install: [],
  modules: ["registry", "config"],
  "modules consumers": ["check", "config"],
  "modules adopt": ["source", "version", ...PIN],
  "modules deprecate": ["reason", "use", "config"],
  "modules yank": ["reason", "use", "config"],
  "modules restore": ["reason", "use", "config"],
  templates: ["registry", "config"],
  "templates apps": ["template", "ref", "registry", "config"],
  request: ["name", "app", "version", "input", "inputs-file", "via", "requested-by", "claimed-by", "registry", "dry-run", "config"],
  "verify-release": ["config"],
  "release publish": ["dry-run", "config"],
  respond: ["mode", "config", "project", "base", "out", "report", "approved", "current", "root", "binary", "branch", "module", "version", "title", "description", "since", "attributions", "wave", "log", "platform", "import"],
  "respond rollout": ["mode", "apply", "dry-run", "config", "provider", "from"],
  comment: ["layers", "out", "forge", "agent", "poll", "when", "requires", "waves", "review", "commit", "prompt", "policy-dir", "change"],
  reach: ["layers", "terragrunt"],
  "pr-lock": ["layers", "forge", "when", "terragrunt"],
  approve: ["plan", "sign", "actor", "dry-run", "no-resume", "report"],
  override: ["rule", "reason", "sign", "actor", "dry-run"],
  "state unlock": ["binary", "config", "actor"],
  "state export": ["version", "out", "actor", "binary", "config"],
  migrate: [],
  action: ["actor", "binary", "config", "decide", "layers", "out", "forge", "from", "resume", "dry-run"],
  ephemeral: ["pr", "head", "reason", "base", "binary", "config", "actor", "out", "report", "plan-only", "prepared", "outcome"],
  notify: ["wave", "outcome", "outcome-json", "report"],
  "notify drift": ["report"],
  "notify unrecorded": ["audit"],
  "notify relay": ["port"],
  "drift-agent": ["report", "out", "policy-dir", "change", "forge"],
  mcp: ["config", ...BUCKET, "propose"],
  "guard install": ["config", "dir", "no-hook"],
  view: ["export", "publish", "reports", "project", "port", "no-open", "config"],
  post: ["forge"],
  "plan-note": ["forge", "report", "notices", "agent-login"],
  "plan-handoff": ["report", "env", "exit"],
  "waves-spec": ["at", "spec", "config", "own-run-jobs"],
  fmt: ["binary", "terragrunt"],
  ci: ["check", "force", "config"],
  review: ["report", "instructions", "forge", "dir"],
  "approval-status": ["forge", "report", "agent-login"],
  "agent check-cost": ["dir"],
  "agent record": ["dir", "feature", "forge", "result", "reason"],
  "control init": ["forge", "config", "dry-run", "force"],
  "control put": ["settings", "estate", "dry-run"],
  "control import": ["config", "dry-run"],
  "control retire": ["dry-run"],
  "control list": [],
  "control reconcile": ["config", "apply", "mode", "project"],
  rollout: ["provider", "from", "apply", "mode", "dry-run", "config"],
  "pin modules": ["providers", "no-init", "lookup", ...PIN],
  "pin providers": ["no-init", "lookup", ...PIN],
  profiles: ["config"],
  "config check": ["config"],
  "config identities": ["env", ...IDENTITIES],
  "forge check": ["require-clouds", ...IDENTITIES],
  help: [],
};

/** The lines whose words chant reads, whole. `promote` and `rollback` name the flags they take themselves (./promotion.ts). */
export function ownedByChant({ cmd, args }: Pick<CommandLine, "cmd" | "args">): boolean {
  if (["check", "run", "components", "commit", "reject", "pipeline", "pause", "resume", "workspace"].includes(cmd)) return true;
  return (cmd === "release" && args[0] !== "publish") || (cmd === "ci" && args[0] === "evidence") || (cmd === "agent" && ["prepare", "run", "land"].includes(args[0] ?? ""));
}

/** Why the line's flags are refused, or undefined. `--json` is each command's own to take or refuse; a line that names no command of terragucci's gets that command's usage instead. */
export function unknownFlags(line: Pick<CommandLine, "cmd" | "args" | "flags">): string | undefined {
  if (ownedByChant(line)) return undefined;
  const two = `${line.cmd} ${line.args[0] ?? ""}`;
  const name = Object.hasOwn(COMMAND_FLAGS, two) ? two : line.cmd;
  if (!Object.hasOwn(COMMAND_FLAGS, name)) return undefined;
  const takes = COMMAND_FLAGS[name]!;
  const extra = Object.keys(line.flags).filter((k) => k !== "json" && k !== "" && !takes.includes(k));
  if (extra.length === 0) return undefined;
  return `${name} does not take ${extra.map((k) => `--${k}`).join(", ")}${takes.length > 0 ? `; it takes ${takes.map((k) => `--${k}`).join(", ")}` : ""}`;
}
