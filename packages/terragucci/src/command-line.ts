/** A command line's words: the command, its flags and its arguments, read one way by the CLI (./cli.ts) and by the config lookup (./config-lookup.ts). */

/** The flags that take no value, on every command that has them. */
const SWITCHES: readonly string[] = [
  "force", "dry-run", "json", "terragrunt", "rest", "again", "poll", "no-cost", "check", "approval-status", "review", "commit", "stand-down", "publish", "no-open", "propose",
  "no-hook", "units", "self-hosted", "no-roots", "require-clouds", "pre-commit", "decide", "resume", "allow-skip", "checkout-release", "urgent", "apply", "plan-only",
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
