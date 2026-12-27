/**
 * The release catalog beside a bucket registry (terragucci#1297, bundle B of
 * terragucci#1289): `catalog/index.html`, a page per module and per version,
 * `catalog/index.json` for the search box and `terragucci modules`, and a
 * `consumers.json` per module.
 *
 * The versions come from the release ledger only (ruling A): every publish
 * records its release with its version (./ledger.ts), and the status records
 * `terragucci modules deprecate | yank | restore` write sit beside them. The
 * registry's own `versions` and `release.json` are never read here.
 *
 * chant reads the ledger, builds the catalog and writes the files that
 * changed (`writeReleaseCatalog`), and the terraform lexicon reads each
 * version's docs and the roots that call it (chant#4598, #4599). This file
 * says what a module version is: its docs, its template.yml and its actions,
 * its attestation, and who calls it. terraform-docs is found on the PATH and
 * prints to stdout, so the module's own README is never written.
 *
 * Every key is under `catalog/`, clear of `_headers` and `providers/`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Hcl2Json } from "@intentius/chant/terraform/parse";
import { writeReleaseCatalog, type CatalogDescription, type CatalogExtraFile, type ReleasedVersion, type WriteReleaseCatalogOptions } from "@intentius/chant/lifecycle/release-catalog-write";
import { findTemplateComponent, parseTemplateSpec } from "@intentius/chant/template-request";
import { ConfigError, type ControlSettings, type RegistrySettings } from "../config";
import { controlConsumers } from "./consumers";
import { findRoots } from "../detect";
import { registryCatalog as tf, releaseCatalog as core } from "../chant-catalog";
import type { ChantModuleConsumer, ChantReleaseCatalogDoc, ChantTerraformDocsRunner } from "../chant-next";
import { loadHclParser } from "../rollout/parser";
import { tryGit } from "./git";
import { attestDir, ATTEST_FILES, LEDGER_ENV, ledgerRefusal } from "./ledger";
import type { CatalogConsumersInput } from "@intentius/chant/product/api";
import { keyFor, registryAddress, tarballName, type RegistryStore } from "./registry";

/** Where the catalog sits under the registry's root. */
export const CATALOG_DIR = "catalog";
/** Each module's call list, beside its catalog page. */
export const CONSUMERS_FILE = "consumers.json";

export interface CatalogModule {
  name: string;
  rel: string;
}

export interface CatalogOptions {
  modules: CatalogModule[];
  /** `roots` from the settings; every root findRoots sees when unset. */
  roots?: string[];
  binary?: string;
  /** `modules.attest`'s key path, when releases are attested. */
  attestKey?: string;
  /** Releases are signed keyless, so each attestation is checked with `terragucci verify-release`. */
  attestKeyless?: boolean;
  dryRun?: boolean;
  parser?: Hcl2Json;
  /** Runs terraform-docs; {@link terraformDocsRunner} by default. */
  terraformDocs?: ChantTerraformDocsRunner;
  /** `control`: the consumers of every project the control repo lists are joined in (./consumers.ts, chant#4600). */
  control?: ControlSettings;
  /** Where the control repo's read token and checkout are named. Default process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface CatalogResult {
  status: "published" | "unchanged" | "skipped";
  detail: string;
  /** The keys written, for tests. */
  written?: string[];
}

/** The catalog's key for a path under it. */
export const catalogKey = (reg: Pick<RegistrySettings, "prefix">, path: string): string => keyFor(reg, `${CATALOG_DIR}/${path}`);

/**
 * terraform-docs from the PATH, run in `dir` with the module's own config
 * and `--output-file ""`, so it prints the markdown instead of writing or
 * injecting it into a file. Null when no binary is installed.
 */
export function terraformDocsRunner(): ChantTerraformDocsRunner {
  return async ({ dir, config }) => {
    const r = spawnSync("terraform-docs", ["--config", config, "--output-file", "", "."], { cwd: dir, encoding: "utf-8", maxBuffer: 1 << 26 });
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error((r.stderr || "").trim() || `terraform-docs exited ${r.status}`);
    return r.stdout;
  };
}

/** The file beside a module that makes it a template (template.yml/v1, chant#4651). */
export const TEMPLATE_FILE = "template.yml";

/**
 * A version's template.yml, as its catalog entry carries it under
 * `fields.terraform.template`: read from the release's own files, so it is
 * the file the release signed. Checked with chant's reader; a file that does not pass is left out, with a note.
 */
function templateField(dir: string): { spec?: unknown; note?: string } {
  const file = join(dir, TEMPLATE_FILE);
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf-8");
  try {
    return { spec: parseTemplateSpec(text) };
  } catch (e) {
    return { note: `${TEMPLATE_FILE} left out of the catalog: ${(e as Error).message.split("\n", 1)[0]}` };
  }
}

/**
 * The `action` blocks a module declares in its own `.tf` files, as
 * `{type, name}` in file order: the day-2 actions an app calling it can run,
 * as `module.<call>.action.<type>.<name>`. Empty without an HCL parser or
 * when a file does not parse.
 */
async function moduleActions(dir: string, parser: Hcl2Json | undefined): Promise<{ type: string; name: string }[]> {
  const files = readdirSync(dir).filter((f) => f.endsWith(".tf")).sort();
  if (files.length === 0) return [];
  const p = parser ?? (await loadHclParser().catch(() => undefined));
  if (!p) return [];
  const out: { type: string; name: string }[] = [];
  for (const f of files) {
    try {
      const tree = (await p.parse(f, readFileSync(join(dir, f), "utf-8"))) as { action?: Record<string, Record<string, unknown>> };
      for (const [type, byName] of Object.entries(tree.action ?? {})) for (const name of Object.keys(byName)) out.push({ type, name });
    } catch {
      // A file the parser refuses names no action here; the docs note says why it did not parse.
    }
  }
  return out;
}

const bare = (v: string): string => v.replace(/^v(?=\d)/, "");

/** What the catalog says of one module version: its docs, its template.yml and its actions. */
async function describeVersion(dir: string, address: string, o: CatalogOptions): Promise<CatalogDescription> {
  const docs = await tf.moduleDocs(dir, { ...(o.parser ? { parser: o.parser } : {}), terraformDocs: o.terraformDocs ?? terraformDocsRunner(), ...(o.binary ? { binary: o.binary } : {}) });
  const template = templateField(dir);
  const actions = await moduleActions(dir, o.parser);
  return {
    fields: { ...tf.terraformCatalogFields(docs, address), ...(template.spec ? { template: template.spec } : {}), ...(actions.length > 0 ? { actions } : {}) },
    notes: [docs.note, template.note].filter((n): n is string => !!n),
  };
}

/** The command that checks a version's signature, when its bundle is on the ledger. */
function attestationOf(repo: string, reg: RegistrySettings, o: CatalogOptions): NonNullable<WriteReleaseCatalogOptions["attestation"]> {
  return (r, prefix) => {
    const signature = `${prefix}${attestDir(r.digest)}/${ATTEST_FILES.signature}`;
    if (tryGit(repo, ["cat-file", "-e", `refs/heads/chant/lifecycle:${signature}`]) === undefined) return undefined;
    const v = r.version;
    const addr = registryAddress(reg, r.component);
    const tarball = v && (reg.download ?? "tarball") === "tarball" ? `${reg.url.replace(/\/+$/, "")}/${addr.path}/${v}/${tarballName(addr, v)}` : undefined;
    const verify = tarball && o.attestKey
      ? `git show origin/chant/lifecycle:${signature} > signature.bundle && curl -sfL ${tarball} | gunzip > module.tar && cosign verify-blob --key ${o.attestKey} --bundle signature.bundle --insecure-ignore-tlog=true module.tar`
      : `terragucci verify-release ${r.component} ${v ?? r.digest}`;
    return { state: "signed", verify };
  };
}

/** Who calls each module: this repo's roots, read from their source files and never a plan, and with `control` every project's. */
async function consumersOf(repo: string, reg: RegistrySettings, o: CatalogOptions, versions: readonly ReleasedVersion[]): Promise<{ consumers: CatalogConsumersInput[]; files: CatalogExtraFile[]; notes: string[] }> {
  const notes: string[] = [];
  let calls: ChantModuleConsumer[] = [];
  const moduleDirs = o.modules.map((m) => m.rel);
  const roots = findRoots(repo, o.roots).filter((root) => !moduleDirs.some((m) => root === m || root.startsWith(`${m}/`)));
  try {
    calls = await tf.moduleConsumers(repo, roots, o.parser);
  } catch (e) {
    notes.push(`consumers left out: ${(e as Error).message.split("\n", 1)[0]}`);
  }
  const consumers: CatalogConsumersInput[] = [];
  const files: CatalogExtraFile[] = [];
  for (const mod of o.modules) {
    const own = versions.filter((v) => v.component === mod.rel);
    if (own.length === 0) continue;
    const address = registryAddress(reg, mod.rel).source;
    const mine = calls.filter((c) => c.module === tf.normalizeModuleSource(address));
    for (const { version } of own) {
      if (!version) continue;
      const on = mine.filter((c) => c.pin !== null && bare(c.pin) === bare(version));
      if (on.length) consumers.push({ component: mod.rel, version, consumers: on.map((c) => ({ root: c.root, file: c.file, address: c.address })) });
    }
    const list = mine.map((c) => ({ root: c.root, file: c.file, address: c.address, kind: c.kind, source: c.source, pin: c.pin }));
    files.push({ path: `${core.componentPath(mod.rel)}/${CONSUMERS_FILE}`, contentType: "application/json", text: `${JSON.stringify({ module: mod.rel, source: address, consumers: list }, null, 2)}\n` });
  }

  // Across a control repo: each project's consumers.json, joined by chant (chant#4600), on the versions this repo publishes.
  if (o.control) {
    try {
      const joined = await controlConsumers(o.control, o.env ?? process.env);
      if (joined) {
        const byAddress = new Map(o.modules.map((m) => [tf.normalizeModuleSource(registryAddress(reg, m.rel).source), m.rel]));
        for (const j of joined.consumers) {
          const rel = byAddress.get(j.component);
          if (rel && j.version && versions.some((v) => v.component === rel && v.version === j.version)) consumers.push({ component: rel, version: j.version, consumers: j.consumers });
        }
        if (joined.problems.length) notes.push(`consumers: ${joined.problems.join("; ")}`);
      }
    } catch (e) {
      notes.push(`consumers across the control repo left out: ${(e as Error).message.split("\n", 1)[0]}`);
    }
  }
  return { consumers, files, notes };
}

/**
 * Build the catalog from the ledger and write the files that changed. A dry
 * run reads nothing and writes nothing.
 */
export async function publishCatalog(repo: string, reg: RegistrySettings, store: RegistryStore, o: CatalogOptions): Promise<CatalogResult> {
  return ledgerRefusal(() => writeReleaseCatalog({
    repo,
    env: LEDGER_ENV,
    store,
    prefix: keyFor(reg, CATALOG_DIR),
    components: o.modules.map((m) => ({ name: m.rel })),
    engine: "terraform",
    describe: (dir, mod) => describeVersion(dir, registryAddress(reg, mod.name).source, o),
    componentFields: (mod) => ({ address: registryAddress(reg, mod.name).source }),
    ...(o.attestKey || o.attestKeyless ? { attestation: attestationOf(repo, reg, o) } : {}),
    consumers: (versions) => consumersOf(repo, reg, o, versions),
    sections: tf.terraformCatalogSections(),
    title: `${new URL(reg.url).host} modules`,
    ...(o.dryRun ? { dryRun: true } : {}),
  }));
}

/** Where `terragucci modules` reads a catalog: another registry's URL, or this repo's `modules.registry`. */
export interface CatalogSource {
  registry?: string;
  settings?: RegistrySettings;
  repo?: string;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Read a registry's catalog for `terragucci modules`. A registry in a repo
 * directory is read from the directory; any other through its URL with the
 * token Terraform would send (`TF_TOKEN_<host>` or a credentials block), so
 * a registry behind `auth: token` answers (terragucci#1289 ruling B).
 */
export async function readCatalog(src: CatalogSource): Promise<ChantReleaseCatalogDoc> {
  const reg = src.settings;
  if (!src.registry && reg?.dir !== undefined && src.repo) {
    const file = join(src.repo, reg.dir, catalogKey(reg, "index.json"));
    if (!existsSync(file)) throw new ConfigError(`${relative(src.repo, file)} is not written yet; terragucci release publish writes it`);
    return core.parseReleaseCatalog(readFileSync(file, "utf-8"));
  }
  const url = src.registry ?? reg?.url;
  if (!url) throw new ConfigError("terragucci modules reads the catalog of modules.registry, which is not set; or name one with --registry <url>");
  // The bucket's prefix is served as the host's root, so the URL alone finds the catalog.
  const base = url;
  const catalog = await tf.readRegistryCatalog(base, src.fetch ? { fetch: src.fetch } : {});
  if (!catalog) throw new ConfigError(`${base.replace(/\/+$/, "")} has no catalog/index.json; terragucci release publish writes it`);
  return catalog;
}

/** The component `name` names: its path, its registry address with or without the host, or its last segment. */
export const findComponent = (catalog: ChantReleaseCatalogDoc, name: string): ChantReleaseCatalogDoc["components"][number] | undefined => findTemplateComponent(catalog, "terraform", name);

/** One line per module: its path, address, newest active version and how many versions are marked. */
export function describeCatalog(catalog: ChantReleaseCatalogDoc): string {
  if (catalog.components.length === 0) return "the catalog lists no modules";
  return catalog.components
    .map((c) => {
      const address = (c.fields.terraform as { address?: string } | undefined)?.address;
      const marked = (state: string) => c.versions.filter((v) => v.status.state === state).length;
      const counts = [`${c.versions.length} version${c.versions.length === 1 ? "" : "s"}`, ...(["deprecated", "yanked"] as const).filter((s) => marked(s) > 0).map((s) => `${marked(s)} ${s}`)];
      return `${c.name}${address ? `  ${address}` : ""}  latest ${c.latest ?? "none active"}  (${counts.join(", ")})`;
    })
    .join("\n");
}

/** A module's versions, newest first, with status, time, commit, consumers and attestation. */
export function describeComponent(c: ChantReleaseCatalogDoc["components"][number]): string {
  const address = (c.fields.terraform as { address?: string } | undefined)?.address;
  const lines = [`${c.name}${address ? ` (${address})` : ""}, latest ${c.latest ?? "none active"}`];
  for (const v of c.versions) {
    const why = v.status.state === "active" ? "" : `${v.status.reason ? `: ${v.status.reason}` : ""}${v.status.replacement ? `; move to ${v.status.replacement}` : ""}`;
    const used = v.consumers.length ? `, ${v.consumers.length} consumer${v.consumers.length === 1 ? "" : "s"}` : "";
    lines.push(`  ${v.version ?? v.digest}  ${v.status.state}${why}  ${v.time.slice(0, 10)}  ${v.commit.slice(0, 12)}  ${v.attestation.state}${used}`);
  }
  return lines.join("\n");
}
