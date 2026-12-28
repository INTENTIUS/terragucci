/**
 * Where a command line runs: in the directory of the nearest terragucci.yml
 * from the shell's directory up to the repository's root, as chant finds
 * every CI product's config (@intentius/chant/product/config-lookup).
 *
 * The directory a command runs in is the repository to every part of
 * terragucci: the roots it finds, the paths in the config, a root's name in
 * the report, on the ledger and in a lock, the project's name, the workspace
 * member, and the files it writes by default. So a command run in a folder
 * moves to the config's directory first, and is then the same run.
 *
 * A root or a glob on the line is a name from the config's directory, as
 * terragucci.yml spells it. A file or a directory, as a flag's value or as an
 * argument, is a path from the shell's directory, and is written from the new
 * one here; so is a root spelled as a path, with `.`, `./` or `../`.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { findProductConfig, ProductConfigLookupError } from "@intentius/chant/product/config-lookup";
import { parseLine } from "./command-line";
import { CONFIG_NAMES, ConfigError } from "./config";

/** The commands that keep the shell's directory: they read no config, or, as Terragrunt's auth provider, the guard and `fmt` do, work on what that directory is. */
const STAYS: readonly string[] = ["", "help", "--help", "install", "auth-provider", "guard", "fmt"];

/** The commands whose argument is a file or a directory, and which argument it is. */
const PATH_ARGS: readonly { line: readonly string[]; arg: number }[] = [
  { line: ["check-root"], arg: 0 },
  { line: ["check-sources"], arg: 0 },
  { line: ["modules", "adopt"], arg: 1 },
  { line: ["import"], arg: 1 },
];

/** The commands whose argument is a root's name, and which argument it is. */
const ROOT_ARGS: readonly { line: readonly string[]; arg: number }[] = [
  { line: ["binary"], arg: 0 },
  { line: ["action"], arg: 0 },
  { line: ["override"], arg: 0 },
  ...["unlock", "export"].flatMap((verb) => [{ line: ["state", verb], arg: 1 }, { line: ["approve", verb], arg: 1 }]),
  { line: ["approve", "action"], arg: 1 },
];

/** The flags whose value is a file or a directory, on every command that takes them. */
const PATH_FLAGS: readonly string[] = [
  "--out", "--output", "--summary", "--report", "--decided", "--spec", "--settings", "--inputs-file", "--log", "--attributions",
  "--prepared", "--outcome", "--outcome-json", "--audit", "--dir", "--change", "--prompt", "--notices", "--export", "--reports",
  "--evidence-dir", "--digest-file", "--from-report", "--params-file",
];

/** Where a line runs when that is not the shell's directory. */
export interface ConfigDirectory {
  dir: string;
  /** The line with each file flag's value as a path from `dir`. */
  argv: string[];
  /** chant's line, which names the config file. */
  notice: string;
}

/** The directory `argv` runs in, when the config it uses is above `cwd`. Undefined with `--config`, or with a config in `cwd`, or with none. */
export function configDirectory(argv: readonly string[], cwd: string): ConfigDirectory | undefined {
  if (STAYS.includes(argv[0] ?? "") || argv.some((a) => a === "--config" || a.startsWith("--config="))) return undefined;
  // Two files in the shell's own directory are refused by the commands that read one.
  if (CONFIG_NAMES.some((n) => existsSync(join(cwd, n)))) return undefined;
  let found;
  try {
    found = findProductConfig(cwd, { names: CONFIG_NAMES, product: "terragucci" });
  } catch (e) {
    if (e instanceof ProductConfigLookupError) throw new ConfigError(e.message);
    throw e;
  }
  if (!found?.notice) return undefined;
  return { dir: found.dir, argv: pathsFrom(found.dir, argv, cwd), notice: found.notice };
}

/** `argv` with each path written from `dir`, where it was written from `cwd`. */
function pathsFrom(dir: string, argv: readonly string[], cwd: string): string[] {
  const moved = (v: string): string => (v === "-" || isAbsolute(v) || /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : relative(dir, resolve(cwd, v)) || ".");
  // `action --from` is a decision's file; on a rollout --from is a version.
  // `--root` is a directory of roots on pin and modules adopt, and a root's name or a glob elsewhere.
  const asPath = (v: string): boolean => /^\.{1,2}(\/|$)/.test(v);
  const isPath = (flag: string, v: string): boolean => PATH_FLAGS.includes(flag) || (flag === "--root" && (argv[0] === "pin" || argv[0] === "modules" || asPath(v))) || (flag === "--from" && argv[0] === "action") || (flag === "--sign" && existsSync(resolve(cwd, v)));
  const { cmd, args, at } = parseLine(argv);
  const takes = (list: typeof PATH_ARGS, i: number): boolean => list.some((c) => c.arg === i && c.line.every((w, n) => (n === 0 ? cmd : args[n - 1]) === w));
  /** Where in the line an argument stands that is a path. */
  const paths = new Set(at.filter((_, i) => takes(PATH_ARGS, i) || (takes(ROOT_ARGS, i) && asPath(args[i]!))));
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") return [...out, ...argv.slice(i)];
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) {
      const flag = a.slice(0, eq);
      const v = a.slice(eq + 1);
      out.push(v !== "" && isPath(flag, v) ? `${flag}=${moved(v)}` : a);
      continue;
    }
    out.push(paths.has(i) ? moved(a) : a);
    const next = argv[i + 1];
    if (a.startsWith("--") && next !== undefined && next !== "" && !next.startsWith("--") && isPath(a, next)) {
      out.push(moved(next));
      i++;
    }
  }
  return out;
}
