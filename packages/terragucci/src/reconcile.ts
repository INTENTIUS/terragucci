/**
 * `terragucci control reconcile`: from a control repo, bring every project's pipeline
 * in line with the config. A dry run (the default) says what each project's
 * pipeline would become. `--apply` pushes a branch to each project that
 * changes and opens a pull request there; it never writes a default branch.
 * One project failing does not stop the others.
 *
 * chant core holds reconcile (chant#4568): its `reconcileProjects` clones
 * each project, pushes the branch and opens or edits the pull request, and
 * terragucci's generator (its generated files, then init) writes the
 * pipeline, with its tips on a dry run.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { reconcileProjects } from "@intentius/chant/ci-control";
import { forgejoForge, githubForge, gitlabForge, type PrForge } from "@intentius/chant/pr-forge";
import { TERRAGUCCI_WORDS } from "./ci-words";
import { ConfigError, forgeFromHost, parseProjectKey, resolveProject, type ResolvedSettings, type TerragucciConfig } from "./config";
import { DEFAULT_TOKEN_ENV, defaultBranch, openPullRequest, type Fetch } from "./forge";
import { findRoots } from "./detect";
import { writePlannedFiles, type PlannedFile } from "@intentius/chant/planned-files";
import { init } from "./init";
import { planGenerate, projectGenerate } from "./generate";
import { loadHclParser } from "./rollout/parser";
import type { ReportTip } from "./report/schema";
import { describeTips, repoTips } from "./tips";

export const BRANCH = "terragucci/pipeline";

export interface ReconcileOptions {
  mode: "dry-run" | "apply";
  /** Only this project key. */
  project?: string;
  fetch?: Fetch;
  env?: Record<string, string | undefined>;
  /** Called before a project's files are written, with the defaults and the delivery that change for it. */
  announce?: (key: string, lines: string[]) => void;
}

export interface ProjectOutcome {
  key: string;
  status: "unchanged" | "would-change" | "pull-request" | "failed";
  changes: PlannedFile[];
  pullRequest?: string;
  error?: string;
  /** Advice on the project's setup. Present on a dry run with tips on. */
  tips?: ReportTip[];
  /** The defaults that moved for a project whose pipeline changes, and the change of delivery (./moved-defaults.ts). */
  movedDefaults?: string[];
  /** Set when the new pipeline delivers another way than the committed one: `keep` is the setting that keeps the committed way. */
  delivery?: { from: string; to: string; keep: string };
}

/** The git identity terragucci commits as, with commit signing off. */
export const IDENTITY = ["-c", "user.name=terragucci", "-c", "user.email=terragucci@users.noreply.intentius.io", "-c", "commit.gpgsign=false"];

/** Where a project is cloned from, and the origin its forge API answers on. */
export function where(key: string, url: string | undefined): { cloneUrl: string; origin: string } {
  const pk = parseProjectKey(key);
  if (!url) return { cloneUrl: `https://${pk.host}/${pk.path}.git`, origin: `https://${pk.host}` };
  // A local path or file:// URL is cloned as it is; the API is still the host's.
  if (url.startsWith("/") || url.startsWith("file://")) return { cloneUrl: url, origin: `https://${pk.host}` };
  const u = new URL(url);
  return { cloneUrl: url.endsWith(".git") ? url : `${url}.git`, origin: `${u.protocol}//${u.host}` };
}

/** The clone URL with the token in it, for an http(s) remote. */
export function withToken(cloneUrl: string, token: string | undefined): string {
  if (!token || !/^https?:\/\//.test(cloneUrl)) return cloneUrl;
  return cloneUrl.replace(/^(https?:\/\/)/, `$1oauth2:${encodeURIComponent(token)}@`);
}

function git(dir: string, args: string[], token?: string): string {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const msg = String((e as { stderr?: string }).stderr ?? (e as Error).message);
    throw new Error(token ? msg.split(token).join("***") : msg);
  }
}

async function tipsOf(dir: string, settings: ResolvedSettings): Promise<ReportTip[]> {
  try {
    const parser = await loadHclParser().catch(() => undefined);
    return await repoTips(dir, findRoots(dir, settings.roots), { settings, ...(parser ? { parser } : {}) });
  } catch {
    return [];
  }
}

/** The section of a project's pull request that says what else changes once it merges: a list item for each notice, with the lines that go on from it under it. */
function movedSection(lines: readonly string[]): string {
  // The trust to give the clouds is a text of several paragraphs, so it has a section of its own.
  const [texts, items] = [lines.filter((l) => l.includes("\n")), lines.filter((l) => !l.includes("\n"))];
  const changes = ["### Changes once this merges", "", ...items.map((l) => (l.startsWith("  ") ? `  - ${l.trim()}` : `- ${l.replace(/^terragucci: /, "")}`))].join("\n");
  return [...(items.length > 0 ? [changes] : []), ...texts.map((t) => `### Update the clouds before this merges\n\n\`\`\`text\n${t}\n\`\`\``)].join("\n\n");
}

type ForgeTarget = Parameters<NonNullable<Parameters<typeof reconcileProjects>[1]["forgeFor"]>>[0];

/** chant's client for a project, whose pull request also says what `lines` hold. */
function forgeSaying(p: ForgeTarget, lines: readonly string[] | undefined, fetch: Fetch | undefined): PrForge {
  const o = { apiBase: p.apiBase, token: p.token, host: p.host, ...(fetch ? { fetch } : {}) };
  const client: PrForge = p.forge === "gitlab" ? gitlabForge({ ...o, project: p.path }) : p.forge === "forgejo" ? forgejoForge({ ...o, repo: p.path }) : githubForge({ ...o, repo: p.path });
  if (!lines?.length) return client;
  const full = (body: string): string => `${body}\n\n${movedSection(lines)}`;
  return {
    ...client,
    openPullRequest: (pr) => client.openPullRequest({ ...pr, body: full(pr.body) }),
    editPullRequest: (n, pr) => client.editPullRequest(n, { ...pr, ...(pr.body !== undefined ? { body: full(pr.body) } : {}) }),
  };
}

/** The project's generated files, written into its clone; a file at a generated path that terragucci did not write fails the project. */
function writeGenerated(dir: string, settings: ResolvedSettings): PlannedFile[] {
  const plan = planGenerate(dir, settings);
  if (plan.foreign.length) throw new ConfigError(plan.foreign.join("; "));
  writePlannedFiles(plan.files);
  return plan.files;
}

export async function reconcile(config: TerragucciConfig, options: ReconcileOptions): Promise<ProjectOutcome[]> {
  if (!config.projects || Object.keys(config.projects).length === 0) {
    throw new ConfigError("reconcile needs a control repo config with projects; in a single repo, run terragucci init");
  }
  return reconcileWithChant(config, options);
}

/**
 * Reconcile through chant's `reconcileProjects` (chant#4568), with
 * terragucci's generator and words. Each project's settings are resolved
 * here, the defaults applied, and a project whose settings do not resolve
 * fails alone. The branch is `terragucci/pipeline` and
 * the token the one `token_env` names, else terragucci's default for the
 * forge.
 */
async function reconcileWithChant(config: TerragucciConfig, options: ReconcileOptions): Promise<ProjectOutcome[]> {
  const keys = options.project ? [options.project] : Object.keys(config.projects!);
  const failed = new Map<string, string>();
  const resolved = new Map<string, ResolvedSettings>();
  const projects: Parameters<typeof reconcileProjects>[0][number][] = [];
  for (const key of keys) {
    try {
      const settings = resolveProject(config, key);
      const pk = parseProjectKey(key);
      const forge = settings.forge ?? forgeFromHost(pk.host);
      if (!forge) throw new ConfigError(`cannot tell which forge ${pk.host} is; set forge for this project`);
      const projectSettings: ResolvedSettings = { ...settings, forge, ...(settings.generate ? { generate: projectGenerate(settings) } : {}) };
      resolved.set(key, projectSettings);
      projects.push({ key, settings: projectSettings as unknown as Record<string, unknown>, forge, ...(settings.url ? { url: settings.url } : {}), tokenEnv: settings.token_env ?? DEFAULT_TOKEN_ENV[forge] });
    } catch (e) {
      failed.set(key, (e as Error).message);
    }
  }
  const tips = new Map<string, ReportTip[]>();
  // What the generator wrote for each project, contents included.
  const written = new Map<string, PlannedFile[]>();
  const moved = new Map<string, string[]>();
  const delivery = new Map<string, NonNullable<ProjectOutcome["delivery"]>>();
  const generate = async (dir: string, target: { key: string; name: string; dryRun: boolean }) => {
    const settings = resolved.get(target.key)!;
    // generate: each root's backend, provider and version files, written into the clone first, so init finds the roots they make.
    const generated = settings.generate ? writeGenerated(dir, settings) : [];
    const result = await init(dir, {
      settings,
      name: target.name,
      dryRun: target.dryRun,
      announce: (lines, files) => {
        // A project already in line gets no pull request, so nothing changes for it here.
        if (files.every((f) => f.status === "unchanged")) return;
        moved.set(target.key, lines);
        options.announce?.(target.key, lines);
      },
    });
    if (result.delivery && moved.has(target.key)) delivery.set(target.key, { from: result.delivery.from, to: result.delivery.to, keep: result.delivery.keep });
    if (target.dryRun && settings.tips) tips.set(target.key, await tipsOf(dir, settings));
    const changes = [...generated, ...result.files].map((f) => ({ ...f, path: relative(dir, f.path) }));
    written.set(target.key, changes);
    return changes.map((f) => ({ path: f.path, status: f.status }));
  };
  const outcomes = projects.length
    ? await reconcileProjects(projects, {
        mode: options.mode,
        words: TERRAGUCCI_WORDS,
        generate,
        forgeFor: (p) => forgeSaying(p, moved.get(p.key), options.fetch),
        env: options.env ?? process.env,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      })
    : [];
  const byKey = new Map(outcomes.map((o) => [o.key, o]));
  return keys.map((key): ProjectOutcome => {
    const why = failed.get(key);
    if (why !== undefined) return { key, status: "failed", changes: [], error: why };
    const o = byKey.get(key)!;
    const t = tips.get(key);
    return { key, status: o.status, changes: o.status === "failed" ? [] : (written.get(key) ?? []), ...(o.pullRequest ? { pullRequest: o.pullRequest } : {}), ...(o.error ? { error: o.error } : {}), ...(t ? { tips: t } : {}), ...(o.status !== "failed" && moved.has(key) ? { movedDefaults: moved.get(key) } : {}), ...(o.status !== "failed" && delivery.has(key) ? { delivery: delivery.get(key) } : {}) };
  });
}

export function describeReconcile(outcomes: ProjectOutcome[], mode: "dry-run" | "apply"): string {
  const lines: string[] = [];
  for (const o of outcomes) {
    const files = o.changes.filter((f) => f.status !== "unchanged").map((f) => `${f.status === "created" ? "new" : "changed"} ${f.path}`);
    if (o.status === "unchanged") lines.push(`${o.key}: unchanged`);
    else if (o.status === "would-change") lines.push(`${o.key}: would write ${files.join(", ")}`);
    else if (o.status === "pull-request") lines.push(`${o.key}: ${files.join(", ")} -> ${o.pullRequest}`);
    else lines.push(`${o.key}: FAILED ${o.error}`);
    if (o.delivery) lines.push(`  its pipeline moves from ${o.delivery.from} to ${o.delivery.to} delivery; ${o.delivery.keep} for this project keeps ${o.delivery.from}`);
    for (const line of describeTips(o.tips ?? [])) lines.push(`  ${line}`);
  }
  const failed = outcomes.filter((o) => o.status === "failed").length;
  lines.push(
    mode === "dry-run"
      ? `dry run: ${outcomes.filter((o) => o.status === "would-change").length} of ${outcomes.length} would change; nothing was written`
      : `${outcomes.filter((o) => o.status === "pull-request").length} pull request(s) opened or updated`,
  );
  if (failed) lines.push(`${failed} project(s) failed`);
  return lines.join("\n");
}
