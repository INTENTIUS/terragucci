/**
 * Whether terragucci can write a pipeline for a repo's settings: the one
 * check `config check` and `init` both make. The config file is checked when
 * it is read (./config.ts), where the forge may be unnamed; here it is known,
 * from the file, the flag or the remote, and so is the shape of the roots.
 */
import { applyRuntimeRepoProblems, runtimeCovers } from "./apply-runtime";
import { applyWhenOf, wholeSettingsProblems, type ForgeName, type ProjectSettings } from "./config";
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

/**
 * The settings a config holds that no job reads, each with the setting that
 * does its work: `promote.approval` where a merge or a pull request applies,
 * and the apply identities beside `apply.runtime`. `settings` are the ones the
 * repo delivers with (./delivery.ts).
 */
export function unreadSettings(settings: ProjectSettings): string[] {
  const out: string[] = [];
  const when = applyWhenOf(settings);
  if (settings.promote?.approval !== undefined && when !== "release") {
    out.push(`promote.approval is set and nothing reads it: it is for the promotes of a release, and apply.when is ${when}; ${when === "merge" ? "apply.approval says which waves of a merge one approval covers, and " : ""}promotion with apply.when: release turns promotes on`);
  }
  const runtime = settings.apply?.runtime;
  if (runtime) {
    const at = (key: string, oidc: { apply_role?: string; gcp?: { apply_service_account?: string } } | undefined): string[] => [...(oidc?.apply_role ? [`${key}.apply.aws`] : []), ...(oidc?.gcp?.apply_service_account ? [`${key}.apply.gcp`] : [])];
    // With apply.runtime.environments the other environments' jobs still take the top-level identity where they have none of their own.
    const covered = Object.entries(settings.environments ?? {}).filter(([name]) => runtimeCovers(runtime, name));
    const unread = [...(runtime.environments ? [] : at("identity", settings.oidc)), ...covered.flatMap(([name, e]) => at(`environments.${name}.identity`, e.oidc))];
    if (unread.length > 0) out.push(`${unread.join(", ")} ${unread.length === 1 ? "is" : "are"} set and no job takes ${unread.length === 1 ? "it" : "them"}: with apply.runtime the machine applies with ${runtime.on === "aws" ? "the service role of the CodeBuild project" : "the identity"} its profile names under ${runtime.on}.profiles in chant.config.ts`);
  }
  return out;
}
