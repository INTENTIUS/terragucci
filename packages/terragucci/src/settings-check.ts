/**
 * Whether terragucci can write a pipeline for a repo's settings: the one
 * check `config check` and `init` both make. The config file is checked when
 * it is read (./config.ts), where the forge may be unnamed; here it is known,
 * from the file, the flag or the remote, and so is the shape of the roots.
 */
import { applyRuntimeRepoProblems } from "./apply-runtime";
import { wholeSettingsProblems, type ForgeName, type ProjectSettings } from "./config";
import { migrationFiles } from "./migrate";

export interface SettingsContext {
  /** The forge the pipeline is for; undefined when nothing names it, which leaves its checks out. */
  forge?: ForgeName;
  /** The checkout, and the shape of its roots; undefined for a project a control repo names and has no checkout of. */
  repo?: { dir: string; kind: string };
  /** How the problems name the settings. Default `config`. */
  where?: string;
}

export function settingsProblems(settings: ProjectSettings, o: SettingsContext): string[] {
  const { defaults: _defaults, projects: _projects, ...own } = settings as ProjectSettings & { defaults?: unknown; projects?: unknown };
  const where = o.where ?? "config";
  return [
    ...new Set([
      ...wholeSettingsProblems({ ...own, ...(o.forge ? { forge: o.forge } : {}) }, where),
      ...(o.repo ? applyRuntimeRepoProblems(own, { kind: o.repo.kind, migrations: migrationFiles(o.repo.dir).length > 0 }, where) : []),
    ]),
  ];
}
