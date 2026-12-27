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
 * Roots, globs and module directories on the line are names from the config's
 * directory, as terragucci.yml spells them. The value of a file flag is a
 * path from the shell's directory, and is written from the new one here.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { findProductConfig, ProductConfigLookupError } from "@intentius/chant/product/config-lookup";
import { CONFIG_NAMES, ConfigError } from "./config";

/** The commands that keep the shell's directory: they read no config, or, as Terragrunt's auth provider and the guard do, read what that directory is. */
const STAYS: readonly string[] = ["", "help", "--help", "install", "auth-provider", "guard"];

/** The flags whose value is a file or a directory, on every command that takes them. */
const PATH_FLAGS: readonly string[] = [
  "--out", "--output", "--summary", "--report", "--decided", "--spec", "--settings", "--inputs-file", "--log", "--attributions",
  "--prepared", "--outcome", "--outcome-json", "--audit", "--dir", "--change", "--prompt", "--notices", "--export", "--reports",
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
  const isPath = (flag: string, v: string): boolean => PATH_FLAGS.includes(flag) || (flag === "--from" && argv[0] === "action") || (flag === "--sign" && existsSync(resolve(cwd, v)));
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
    out.push(a);
    const next = argv[i + 1];
    if (a.startsWith("--") && next !== undefined && next !== "" && !next.startsWith("--") && isPath(a, next)) {
      out.push(moved(next));
      i++;
    }
  }
  // `import <source> <file>`: the settings file to read.
  if (out[0] === "import" && out[2] !== undefined && !out[2].startsWith("--") && !out[1]!.startsWith("--")) out[2] = moved(out[2]);
  return out;
}
