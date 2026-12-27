/**
 * Apps from templates: `terragucci templates` and `terragucci request`.
 *
 * A template is a module whose release carries a `template.yml`
 * (template.yml/v1, chant#4651) beside its code. The file is in the signed
 * release, and publish copies it into the version's catalog entry under
 * `fields.terraform.template` (./publish/catalog.ts), so the catalog answers
 * which versions are templates, their attestation and their form fields.
 *
 * chant lists the templates and turns a request into one pull request on
 * `request/<template>/<app>` (`@intentius/chant/template-request`), with the
 * files the terraform lexicon renders
 * (`@intentius/chant-lexicon-terraform/template`). This file says where the
 * catalog, the app roots and the forge are in terragucci's config, adds the
 * files `generate` writes for a new root, and prints the results.
 *
 * With `--app`, the request is for an add-on: one module call in
 * `addon-<name>.tf` in the existing app's root (ruling C of chant#4642), so
 * the app and its add-ons plan and apply together.
 *
 * Nothing here plans, approves, applies or merges: the pull request is an
 * ordinary one, which the pipeline plans and a person reviews and merges.
 */
import type { Hcl2Json } from "@intentius/chant/terraform/parse";
import { forgeClient } from "@intentius/chant/pr-forge";
import {
  listTemplates as listEngineTemplates,
  requestFromTemplate,
  TemplateRequestPushError,
  type RenderedFile,
  type RequestFromTemplateResult,
  type RequestRefusal,
  type TemplateRow,
} from "@intentius/chant/template-request";
import { terraformTemplates } from "@intentius/chant-lexicon-terraform/template";
import { ConfigError, deliverySettings, TEMPLATES_APPS, type ResolvedSettings } from "./config";
import type { ChantReleaseCatalogDoc, ChantTemplateRequest } from "./chant-next";
import { productWords } from "./ci-words";
import { globMatch } from "./detect";
import { DEFAULT_TOKEN_ENV, type Fetch } from "./forge";
import { GENERATED_FILES, renderRoot, rootSettings } from "./generate";
import { readCatalog } from "./publish/catalog";
import { REQUESTS_FILE } from "./report/audit";
import { forgeOf } from "./respond/change";
import { loadHclParser } from "./rollout/parser";
import { detectShape } from "./shape";

export { REQUESTS_FILE };
export { findTemplate, type RequestRefusal, type TemplateRow } from "@intentius/chant/template-request";

/** The key terraform's facts sit under in a catalog. */
export const TERRAFORM = "terraform";

/** Where a request comes from. */
export const REQUEST_VIA = ["form", "mcp", "cli"] as const;
export type RequestVia = (typeof REQUEST_VIA)[number];

/** `templates`, its defaults filled in. */
export function templatesSettings(settings: Pick<ResolvedSettings, "templates">): { registry?: string; apps: string; require: "signed" | "any" } {
  const t = settings.templates ?? {};
  return { ...(t.registry ? { registry: t.registry } : {}), apps: t.apps ?? TEMPLATES_APPS, require: t.require ?? "signed" };
}

/** The catalog the templates are read from: `templates.registry`'s, else `modules.registry`'s. */
export async function readTemplatesCatalog(cwd: string, settings: ResolvedSettings, o: { registry?: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } = {}): Promise<ChantReleaseCatalogDoc> {
  const registry = o.registry ?? settings.templates?.registry;
  const reg = registry ? undefined : settings.modules?.registry;
  if (!registry && !reg) throw new ConfigError("terragucci templates reads the release catalog of templates.registry or modules.registry, and neither is set; or name one with --registry <url>");
  return readCatalog({ ...(registry ? { registry } : {}), ...(reg ? { settings: reg } : {}), repo: cwd, ...(o.fetch ? { fetch: o.fetch } : {}) });
}

/** Each template in the catalog with a version a request may name, by its address. */
export const listTemplates = (catalog: ChantReleaseCatalogDoc, require: "signed" | "any"): TemplateRow[] => listEngineTemplates(catalog, TERRAFORM, require);

/** One line per template: its address, kind, newest version and how many may be requested. */
export function describeTemplates(rows: readonly TemplateRow[]): string {
  if (rows.length === 0) return "the catalog lists no template with a version a request may name";
  return rows.map((r) => `${r.template}  ${r.kind}  latest ${r.latest}  (${r.versions.length} version${r.versions.length === 1 ? "" : "s"})  ${r.description}`).join("\n");
}

/** A template's versions and its form fields. */
export function describeTemplate(r: TemplateRow): string {
  const lines = [`${r.template} (${r.address}), ${r.kind}, latest ${r.latest}`, `  ${r.description}`, "  versions:"];
  for (const v of r.versions) lines.push(`    ${v.version}  ${v.attestation}  ${v.time.slice(0, 10)}  ${v.commit.slice(0, 12)}`);
  lines.push("  inputs:");
  for (const f of r.fields) {
    const kind = f.of ? `${f.kind} of ${f.of}` : f.kind;
    const how = f.sensitive ? "sensitive, from the app's secret store" : f.required ? "required" : `default ${JSON.stringify(f.default ?? null)}`;
    lines.push(`    ${f.name}  ${kind}  ${how}${f.label !== f.name ? `  "${f.label}"` : ""}`);
  }
  return lines.join("\n");
}

// ── request ──────────────────────────────────────────────────────────────────

export interface RequestOptions {
  cwd: string;
  settings: ResolvedSettings;
  /** The template: `acme/bucket/aws`, its full address or its path. */
  template: string;
  /** The app's name, or with `app` the add-on's. */
  name: string;
  /** An add-on request: the existing app the add-on's module call goes into. */
  app?: string;
  /** Default: the template's newest version a request may name. */
  version?: string;
  /** Values as JSON, from `--inputs-file`. */
  inputs?: Record<string, unknown>;
  /** Values as typed on the command line (`--input k=v`), read by the input's kind; over `inputs`. */
  rawInputs?: Record<string, string>;
  via: RequestVia;
  /** Who asked, as the forge vouches for it: the run's actor. */
  requestedBy: string;
  /** Who the client says asked (a form's signed-in person); the forge does not vouch for it, so it is shown as claimed. */
  claimedBy?: string;
  dryRun: boolean;
  /** `--registry`: another registry's catalog. */
  registry?: string;
  env?: NodeJS.ProcessEnv;
  /** The forge API's fetch. */
  fetch?: Fetch;
  /** The catalog's fetch, for a registry read over HTTP. */
  catalogFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** The HCL parser an add-on request reads the app's root with; default `@cdktn/hcl2json`. */
  parser?: Hcl2Json;
  /** Where a note goes; stdout carries `--json`'s envelope, so stderr by default. */
  log?: (line: string) => void;
  /** A paragraph after chant's request body, such as the footer of a pull request opened over MCP. */
  footer?: string;
}

export type RequestResult =
  | { ok: true; dryRun: true; branch: string; files: string[] }
  | { ok: true; dryRun: false; branch: string; files: string[]; title: string; pull_request: number; url: string; existing: boolean; request: ChantTemplateRequest }
  | { ok: false; code: string; refusals: RequestRefusal[] };

/** The terragucci command that gets past a refusal, added to chant's reason. */
const NEXT: Record<string, (addon: boolean) => string> = {
  "wrong-kind": (addon) => (addon ? "leave out --app to make an app" : "--app names it"),
  "not-an-app": () => "terragucci templates apps lists the apps",
};

/**
 * Turn a request into a pull request, or into the list of its files with
 * `dryRun`. Without `app`, the pull request adds a new app's root; with it,
 * one add-on's module call in that app's root. A refusal pushes nothing.
 */
export async function request(o: RequestOptions): Promise<RequestResult> {
  const { cwd, settings } = o;
  const env = o.env ?? process.env;
  const log = o.log ?? ((l: string) => console.error(l));
  const shape = detectShape(cwd, settings);
  if (shape.kind !== "roots") throw new ConfigError(`terragucci request writes a plain root, and this repo is a ${shape.kind} repo, whose roots it does not write`);
  const t = templatesSettings(settings);
  const catalog = await readTemplatesCatalog(cwd, settings, { ...(o.registry ? { registry: o.registry } : {}), ...(o.catalogFetch ? { fetch: o.catalogFetch } : {}) });
  const parser = o.parser ?? (o.app !== undefined ? await loadHclParser("terragucci request --app reads the app's root") : undefined);

  let r: RequestFromTemplateResult;
  try {
    r = await requestFromTemplate({
      repo: cwd,
      engine: terraformTemplates(parser ? { parser } : {}),
      catalog,
      apps: t.apps,
      require: t.require,
      template: o.template,
      name: o.name,
      ...(o.app !== undefined ? { app: o.app } : {}),
      ...(o.version !== undefined ? { version: o.version } : {}),
      ...(o.inputs ? { inputs: o.inputs } : {}),
      ...(o.rawInputs ? { rawInputs: o.rawInputs } : {}),
      via: o.via,
      requestedBy: o.requestedBy,
      ...(o.claimedBy ? { claimedBy: o.claimedBy } : {}),
      dryRun: o.dryRun,
      forge: () => requestForge(o, env),
      rootProblem: (root) =>
        settings.roots && !settings.roots.some((g) => globMatch(g, root))
          ? `${root} matches none of roots (${settings.roots.join(", ")}), so the pipeline would never plan it; add a glob for templates.apps to roots`
          : undefined,
      rootFiles: (root) => generatedFiles(settings, root),
      ...(o.footer ? { footer: o.footer } : {}),
      // The branch's root, where terragucci keeps its records and `terragucci audit record` reads the requests, in a workspace member too.
      ledgerPrefix: "",
      words: productWords(),
      env,
      log: (line) => log(`terragucci: ${line}`),
    });
  } catch (e) {
    throw e instanceof TemplateRequestPushError ? new ConfigError(e.message) : e;
  }
  if (!r.ok) {
    return { ...r, refusals: r.refusals.map((x) => (NEXT[x.code] ? { ...x, reason: `${x.reason}; ${NEXT[x.code]!(o.app !== undefined)}` } : x)) };
  }
  if (r.dryRun) return { ok: true, dryRun: true, branch: r.branch, files: r.files };
  const { pullRequest, ...rest } = r;
  return { ...rest, pull_request: pullRequest };
}

/** The forge the pull request is opened on, with the token `templates.token_env`, `token_env` or TG_TOKEN holds. */
function requestForge(o: RequestOptions, env: NodeJS.ProcessEnv) {
  const settings = deliverySettings(o.settings, "templates");
  const target = forgeOf(o.cwd, settings, env);
  const token = env.TG_TOKEN || target.token;
  if (!token) throw new ConfigError(`${settings.token_env ?? DEFAULT_TOKEN_ENV[target.kind]} (or TG_TOKEN) is not set; it holds the forge token the pull request is opened with`);
  return forgeClient({ ...target, token }, o.fetch ?? globalThis.fetch);
}

/** The files `generate` writes for a new root. */
function generatedFiles(settings: ResolvedSettings, root: string): RenderedFile[] {
  if (!settings.generate) return [];
  const made = renderRoot(rootSettings(settings.generate, root, settings));
  return (Object.entries(GENERATED_FILES) as [keyof typeof GENERATED_FILES, string][]).flatMap(([kind, path]) => {
    const text = made[kind];
    return text === undefined ? [] : [{ path, text }];
  });
}
