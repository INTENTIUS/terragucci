/**
 * `modules.require: attested`: tf-check and tf-plan refuse a root that pins a
 * release of a checked source unless the release verifies.
 *
 * The checked sources are this repo's own published modules, when
 * `modules.attest` is on (its git URL for `git-tags`, each `oci://` target,
 * and the host of `modules.registry`), and each publisher `modules.trusted`
 * lists. A registry source's pin is its `version`; the registry's download
 * answer says where that version is (a tarball, a git tag, an OCI artifact),
 * and the release there is checked as that kind of source is. A module call whose source is
 * none of them is not checked. For one that is, the pin must name one release
 * (a tag or a digest), and that release must verify as `verify-release`
 * verifies it: the bytes the tag names now are in a record of the publisher's
 * release ledger, from the tag's commit, and their signature, provenance and
 * SBOM verify against the publisher's public key.
 *
 * The setting and the keys are read from the base when there is one, as the
 * policy is, so a pull request cannot turn the check off or trust a key of
 * its own; a pull request may turn it on. chant picks the config that governs
 * and walks the pins (`lifecycle/release-require`); the releases, and how one
 * verifies, are terragucci's publisher here (modulePublisher).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import type { KeyObject } from "node:crypto";
import type { Hcl2Json } from "@intentius/chant/terraform/parse";
import { isEmptyBase } from "@intentius/chant/gate-decision";
import { governingRequire, requireReleases, type PackageUse, type PublishedRelease, type RequirePublisher } from "@intentius/chant/lifecycle/release-require";
import { isTerragruntFile, readModulePin } from "@intentius/chant-lexicon-terraform/pin";
import { CONFIG_NAMES, ConfigError, resolveProject, resolveRepo, type ModulesSettings, type SourceProxy } from "../config";
import { registryProxies } from "../sources";
import { loadHclParser } from "../rollout/parser";
import { stackUnitSource } from "../tg-stacks";
import { configAtBase, unreadableBase, type TrustedOptions } from "../report/policy";
import { pinFiles, pinVersion } from "../rollout/pins";
import { moduleTarAt } from "./archive";
import { attestKey } from "./attest";
import { keylessSetting, ownKeylessTrust, trustedKeylessTrust, trustedRootPath } from "./keyless";
import { fetchLedger, shown, type Ledger } from "./ledger";
import { releaseCatalog } from "../chant-catalog";
import type { ChantReleaseCatalog } from "../chant-next";
import { Registry, installable, notInstallable, parseOci, type Fetch, type Manifest } from "./oci";

const DIGEST = /^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[0-9a-fA-F]{32,}$/;
import { fetchTarball, parseRegistrySource, registryHost, registryLocation, RegistryError } from "./registry";
import { AttestationError, publicKey, verifyRelease, type Trust } from "./verify";

/** One publisher whose releases are checked. */
export interface CheckedSource {
  kind: "git" | "oci" | "registry";
  /** The normalised git URL of the publishing repo, the `oci://` prefix, or a registry's host. */
  match: string;
  /** The publisher's public key, or the identity they sign keyless with. */
  key: Trust;
  /** Where `key` was read from: the key file, or the trusted root of an identity. */
  keyPath: string;
  /** Where the release ledger is read: `origin`, or a URL. */
  ledger: string;
  /** git: where the tags are fetched from, when not the source's own URL (`origin` for this repo). */
  tags?: string;
}

/** A git URL or oci:// address, compared without `git::`, credentials, `.git` or a trailing slash, its scheme and host in lower case. */
export function normalizeSource(url: string): string {
  return url
    .trim()
    .replace(/^git::/, "")
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1")
    .replace(/^([a-z][a-z0-9+.-]*:\/\/[^/]+)/i, (m) => m.toLowerCase())
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}

/** A git module source split into the repo URL, the directory in it, and the rest. */
export function splitGitSource(source: string): { url: string; subdir: string } | undefined {
  const s = source.replace(/^git::/, "").split("?")[0]!;
  const scheme = s.indexOf("://");
  if (scheme < 0) return undefined;
  const at = s.indexOf("//", scheme + 3);
  return at < 0 ? { url: s, subdir: "" } : { url: s.slice(0, at), subdir: s.slice(at + 2).replace(/\/+$/, "") };
}

/**
 * An `oci://` module source's package, without its query and without the
 * `//<subdir>` that picks a directory inside it: the release of
 * `oci://host/acme/net//nested/inner?tag=1.0.0` is the one at
 * `oci://host/acme/net`.
 */
export function ociRepository(source: string): string {
  const s = source.split("?")[0]!;
  const at = s.indexOf("//", "oci://".length);
  return at < 0 ? s : s.slice(0, at);
}

/** What `modules:` governs the check, and how its key files are read. */
export interface GoverningModules {
  modules?: ModulesSettings;
  /** Reads a repo file as the governing config sees it: at the base, or in the checkout. */
  read(path: string): string | undefined;
  from: "checkout" | "base";
}

/**
 * The `modules:` settings in force: the base's when it requires attested
 * releases (a pull request cannot drop the check or swap a key), else the
 * checkout's. chant's governingRequire looks for the config at the base under
 * every name it may have, so a pull request that renames or deletes the file
 * turns nothing off. A base the checkout lacks, or a config there that names
 * `require` and cannot be read, is a ConfigError.
 */
export async function governingModules(repo: string, checkout: ModulesSettings | undefined, base: string | undefined, options: TrustedOptions = {}): Promise<GoverningModules> {
  const fromDisk = (path: string): string | undefined => (existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf-8") : undefined);
  if (!base || isEmptyBase(base)) return { modules: checkout, read: fromDisk, from: "checkout" };
  const missing = unreadableBase(repo, base);
  if (missing) throw new ConfigError(`modules.require could not be read at the base: ${missing}`);
  // A base commit that holds no file has no config in force, and chant would take it for a missing commit.
  if (spawnSync("git", ["-C", repo, "ls-tree", "--full-tree", base], { encoding: "utf-8" }).stdout === "") return { modules: checkout, read: fromDisk, from: "checkout" };
  // chant reads a commit's files from the repository's root, and this repo may be a directory in one.
  const at = (args: string[]): string => spawnSync("git", ["-C", repo, "rev-parse", ...args], { encoding: "utf-8" }).stdout.trim();
  const prefix = at(["--show-prefix"]);
  const given = options.config ? relative(repo, options.config).split("\\").join("/") : undefined;
  const dir = given ? posix.dirname(given) : ".";
  const configs = [...new Set([...(given && !given.startsWith("../") ? [given] : []), ...CONFIG_NAMES.map((n) => posix.join(dir, n))])];
  // The base's config, folded and checked as terragucci reads any: chant's own read finds it and hands its text here.
  const read = await configAtBase(repo, base, options);
  let atBase = true;
  const governing = governingRequire<ModulesSettings | undefined>({
    repo: at(["--show-toplevel"]) || repo,
    base,
    configs: configs.map((c) => `${prefix}${c}`),
    parse: (text) => {
      // The checkout's own settings came in, read already.
      if (!atBase) return checkout;
      if ("config" in read) return (options.project ? resolveProject(read.config, options.project) : resolveRepo(read.config)).modules;
      if (/\brequire\b/.test(text)) throw new ConfigError(`modules.require could not be read at the base: ${read.error}`);
      return undefined;
    },
    requires: (m) => {
      atBase = false;
      return m?.require === "attested";
    },
  });
  if (governing.from === "base") return { modules: governing.config, from: "base", read: (path) => governing.read(`${prefix}${posix.normalize(path)}`) };
  return { modules: checkout, read: fromDisk, from: "checkout" };
}

/** The sources `require: attested` checks. Throws AttestationError when a key cannot be read. */
export function checkedSources(repo: string, governing: GoverningModules): CheckedSource[] {
  const m = governing.modules;
  if (m?.require !== "attested") return [];
  const key = (path: string, whose: string): KeyObject => {
    const pem = governing.read(path);
    if (!pem) throw new AttestationError(`${whose} public key ${path} is not in the repo${governing.from === "base" ? " at the base" : ""}`);
    return publicKey(pem, path);
  };
  const out: CheckedSource[] = [];
  const ownKeyless = keylessSetting(m.attest);
  const own = ownKeyless ? trustedRootPath(ownKeyless) : attestKey(m.attest);
  if (own) {
    const targets = m.publish === undefined ? [] : Array.isArray(m.publish) ? m.publish : [m.publish];
    let k: Trust;
    if (ownKeyless) {
      const origin = spawnSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf-8" });
      if (governing.read(own) === undefined) throw new AttestationError(`this repo's sigstore trusted root ${own} is not in the repo${governing.from === "base" ? " at the base" : ""}`);
      try {
        k = ownKeylessTrust(repo, ownKeyless, origin.status === 0 ? origin.stdout.trim() : undefined, governing.read);
      } catch (e) {
        if (e instanceof ConfigError) throw new AttestationError(e.message);
        throw e;
      }
    } else k = key(own, "this repo's");
    for (const t of targets) {
      if (t === "git-tags") {
        const origin = spawnSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf-8" });
        if (origin.status === 0 && origin.stdout.trim()) out.push({ kind: "git", match: normalizeSource(origin.stdout.trim()), key: k, keyPath: own, ledger: "origin", tags: "origin" });
      } else if (t.startsWith("oci://")) {
        out.push({ kind: "oci", match: normalizeSource(t), key: k, keyPath: own, ledger: "origin" });
      }
    }
    if (m.registry) out.push({ kind: "registry", match: registryHost(m.registry), key: k, keyPath: own, ledger: "origin", tags: "origin" });
  }
  for (const t of m.trusted ?? []) {
    const whose = `the trusted source ${shown(t.source)}'s`;
    const trust = t.identity ? trustedKeylessTrust({ identity: t.identity, ...(t.trusted_root ? { trusted_root: t.trusted_root } : {}) }, whose, governing.read) : key(t.key!, whose);
    out.push({ kind: t.source.startsWith("oci://") ? "oci" : "git", match: normalizeSource(t.source), key: trust, keyPath: t.identity ? trustedRootPath(t) : t.key!, ledger: t.ledger });
  }
  return out;
}

/** One module call a root makes. */
export interface RootCall {
  file: string;
  /** `module.<name>`, `terraform` in a terragrunt.hcl, or `unit.<name>` in a terragrunt.stack.hcl. */
  call: string;
  source: string;
  version?: string;
}

/**
 * Every module call in a root's `.tf` files and its terragrunt.hcl, and for
 * a unit an explicit stack generates from a remote source, its `unit` block
 * in the stack file.
 */
export async function rootCalls(repo: string, root: string, parser: Hcl2Json): Promise<RootCall[]> {
  const out: RootCall[] = [];
  const stacked = await stackUnitSource(repo, root, parser);
  if (stacked) out.push({ file: stacked.file, call: `unit.${stacked.name}`, source: stacked.source });
  for (const file of pinFiles(repo, root)) {
    const tree = (await parser.parse(file, readFileSync(join(repo, file), "utf-8"))) as Record<string, unknown>;
    const bodies: Array<[string, Record<string, unknown>]> = [];
    if (isTerragruntFile(file)) for (const b of (tree.terraform as Record<string, unknown>[] | undefined) ?? []) bodies.push(["terraform", b]);
    else for (const [name, list] of Object.entries((tree.module as Record<string, Record<string, unknown>[]> | undefined) ?? {})) for (const b of list) bodies.push([`module.${name}`, b]);
    for (const [call, b] of bodies) {
      if (typeof b.source === "string") out.push({ file, call, source: b.source, ...(typeof b.version === "string" ? { version: b.version } : {}) });
    }
  }
  return out;
}

/** One call `require` refused, with what it pins and why. */
export interface PinRefusal {
  file: string;
  call: string;
  /** The source without its pin. */
  module: string;
  version: string;
  why: string;
}

export interface PinCheck {
  refused: PinRefusal[];
  /** The calls that verified, as `<call> <module> <version>`. */
  verified: string[];
}

export interface RequireOptions {
  fetch?: Fetch;
  env?: NodeJS.ProcessEnv;
  /** Ledgers already read in this run, by where they were read. */
  ledgers?: Map<string, Ledger | undefined>;
  /** `sources.proxies`: a pin written through one is checked as its upstream, and read through the proxy (terragucci#1302). */
  proxies?: readonly SourceProxy[];
}

function fetchTag(repo: string, remote: string, tag: string): string | undefined {
  const local = `refs/terragucci/pins/${createHash("sha256").update(`${remote}\n${tag}`).digest("hex").slice(0, 16)}`;
  const f = spawnSync("git", ["-C", repo, "fetch", "-q", "--no-tags", "--no-write-fetch-head", remote, `+refs/tags/${tag}:${local}`], { encoding: "utf-8" });
  if (f.status !== 0) return undefined;
  const c = spawnSync("git", ["-C", repo, "rev-list", "-n", "1", local], { encoding: "utf-8" });
  return c.status === 0 ? c.stdout.trim() : undefined;
}

const bareVersion = (v: string): string => v.replace(/^v(?=\d)/, "");

/**
 * Why a pin is refused because its release is yanked (terragucci#1298), or
 * undefined: the publisher's latest status record for the release the pin
 * names, matched by the version its release record carries. The version to
 * move to is the record's replacement, else the newest recorded version that
 * is not yanked.
 */
export function yankedPin(ledger: Ledger, module: string, pin: string, core: Pick<ChantReleaseCatalog, "parseReleaseStatus" | "statusOf">): string | undefined {
  if (!ledger.status) return undefined;
  const statuses = core.parseReleaseStatus(ledger.status).records;
  const names = (component: string): boolean => component === module || posix.basename(component) === module;
  const releases = ledger.records.filter((r) => r.releaseVersion && names(r.component));
  for (const r of releases.filter((x) => bareVersion(x.releaseVersion!) === bareVersion(pin))) {
    const { status, record } = core.statusOf(statuses, r.component, r.digest);
    if (status !== "yanked") continue;
    const open = releases
      .filter((x) => x.component === r.component && core.statusOf(statuses, x.component, x.digest).status !== "yanked")
      .map((x) => x.releaseVersion!)
      .sort((a, b) => {
        const pa = a.split(".").map(Number);
        const pb = b.split(".").map(Number);
        return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
      });
    const to = record?.replacement ?? open.at(-1);
    return `${r.component} ${r.releaseVersion} is yanked${record?.reason ? ` (${record.reason})` : ""}${record?.actor ? ` by ${record.actor}` : ""}; ${to ? `move the pin to ${to}` : "no other version of it is open to move to"}`;
  }
  return undefined;
}

/** A module call as chant's check walks it. */
interface ModuleUse extends PackageUse {
  call: string;
}

/** Check every call of one root against the checked sources. */
export async function checkRootPins(repo: string, root: string, sources: CheckedSource[], parser: Hcl2Json, options: RequireOptions = {}): Promise<PinCheck> {
  if (sources.length === 0) return { refused: [], verified: [] };
  const uses = (await rootCalls(repo, root, parser)).map((c): ModuleUse => {
    const pin = readModulePin(c.source, c.version);
    return { file: c.file, call: c.call, package: pin.module, version: pin.pin, ...(pin.pin === null ? { unpinned: `it pins no release (${pin.unpinned ?? "no pin"}), and modules.require: attested checks one` } : {}) };
  });
  const got = await requireReleases(uses, [await modulePublisher(repo, sources, options)]);
  return {
    refused: got.refused.map(({ use, reason }) => ({ file: use.file, call: use.call, module: use.package, version: use.version ?? "no version", why: reason })),
    verified: got.verified.map(({ use }) => `${use.call} ${use.package} ${use.version}`),
  };
}

/** One pinned release, and where its publisher keeps it. */
interface PinnedRelease {
  source: CheckedSource;
  module: string;
  /** The module source, its proxy's address replaced by the upstream's. */
  base: string;
  pinned: string;
  /** Whether `base` is a registry address, which says where the version is. */
  registry: boolean;
  git?: { url: string; subdir: string };
  oci?: string;
}

/** The checked sources as chant's publisher: the one release a call pins, from the first source that publishes it, and why it does not verify. */
async function modulePublisher(repo: string, sources: CheckedSource[], options: RequireOptions): Promise<RequirePublisher<ModuleUse>> {
  const env = options.env ?? process.env;
  const ledgers = options.ledgers ?? new Map<string, Ledger | undefined>();
  // A proxy stands a source in for its upstream: the pin is checked as the upstream's, and read through the proxy.
  const proxied = await registryProxies(options.proxies);
  const ledgerAt = (where: string): Ledger | undefined => {
    if (!ledgers.has(where)) ledgers.set(where, fetchLedger(repo, where));
    return ledgers.get(where);
  };
  const releases = async (use: ModuleUse): Promise<PublishedRelease[] | undefined> => {
    const written = use.package.split("?")[0]!;
    const base = (proxied && proxied.lib.moduleThroughProxy(written, proxied.list)?.upstream) ?? written;
    let source: CheckedSource | undefined;
    let module = "";
    let git: { url: string; subdir: string } | undefined;
    let oci: string | undefined;
    const reg = parseRegistrySource(base);
    if (reg) {
      source = sources.find((s) => s.kind === "registry" && s.match === reg.host);
      module = reg.name;
    } else if (base.startsWith("oci://")) {
      oci = ociRepository(base);
      const n = normalizeSource(oci);
      source = sources.find((s) => s.kind === "oci" && n.startsWith(`${s.match}/`));
      module = posix.basename(n);
    } else {
      git = splitGitSource(base);
      if (git) {
        source = sources.find((s) => s.kind === "git" && normalizeSource(git!.url) === s.match);
        module = git.subdir;
      }
    }
    if (!source) return undefined;
    const at = { source, module, base, pinned: use.version ?? "", registry: reg !== undefined, git, oci };
    return use.version === null ? [] : [{ version: use.version, problem: () => problem(at) }];
  };
  /** Why the release a call pins does not verify, or undefined when it does. */
  const problem = async ({ source, module, base, pinned, registry: reg, git, oci }: PinnedRelease): Promise<string | undefined> => {
    let ledger: Ledger | undefined;
    try {
      ledger = ledgerAt(source.ledger);
    } catch (e) {
      return (e as Error).message;
    }
    if (!ledger) return `${shown(source.ledger)} has no chant/lifecycle branch, so no release is recorded`;
    // A yanked release is refused before anything is fetched; it stays in the registry, so the refusal is the only stop.
    const yanked = yankedPin(ledger, module, pinned, releaseCatalog);
    if (yanked) return yanked;
    const verifyGit = (url: string, subdir: string, tag: string): void => {
      if (!subdir) throw new AttestationError("the source names no module directory (//<path>)");
      const commit = fetchTag(repo, source!.tags ?? url, tag);
      if (!commit) throw new AttestationError(`${tag} is not a tag of ${shown(url)}`);
      const bytes = moduleTarAt(repo, commit, subdir);
      if (!bytes) throw new AttestationError(`the tag ${tag} holds no ${subdir}`);
      verifyRelease({ module: subdir, version: pinVersion(tag), bytes, commit }, ledger!, source!.key);
    };
    const verifyOci = async (repoUrl: string, tag: string): Promise<void> => {
      const { host, repo: path } = parseOci(repoUrl.replace(/\/+$/, ""));
      const registry = new Registry(host, {
        fetch: options.fetch,
        scheme: /^(1|true|yes)$/i.test(env.TERRAGUCCI_REGISTRY_INSECURE ?? "") ? "http" : "https",
        user: env.TERRAGUCCI_REGISTRY_USER,
        password: env.TERRAGUCCI_REGISTRY_PASSWORD,
      });
      const bytes = await registry.manifestBytes(path, tag);
      if (!bytes) throw new AttestationError(`${host}/${path} has no ${tag}`);
      let manifest: Manifest;
      try {
        manifest = JSON.parse(bytes.toString("utf-8")) as Manifest;
      } catch {
        throw new AttestationError(`${host}/${path} ${tag} is not an OCI manifest`);
      }
      if (!installable(manifest)) {
        const fix = DIGEST.test(tag)
          ? "an earlier terragucci pushed it as a tar; pin the tag, or the digest the publisher's next publish run prints for it as archive/zip"
          : "an earlier terragucci pushed it as a tar; the publisher's next publish run republishes the tag as archive/zip";
        throw new AttestationError(`${notInstallable(`${host}/${path}${DIGEST.test(tag) ? "@" : ":"}${tag}`, manifest)} (${fix})`);
      }
      verifyRelease({ module: posix.basename(path), version: tag, bytes, byName: true }, ledger!, source!.key);
    };
    try {
      if (reg) {
        // Where the registry says the version is, checked as that kind of source.
        const location = proxied
          ? await proxied.lib.registryLocation(base, pinned, { proxies: proxied.list, ...(options.fetch ? { fetch: options.fetch } : {}) })
          : await registryLocation(base, pinned, options.fetch);
        const query = new URLSearchParams(location.split("?")[1] ?? "");
        if (location.startsWith("oci://")) {
          const tag = query.get("tag");
          if (!tag) throw new AttestationError(`the registry points ${pinned} at ${location}, which names no tag`);
          await verifyOci(ociRepository(location), tag);
        } else if (location.startsWith("git::") || splitGitSource(location)?.url.endsWith(".git")) {
          const at = splitGitSource(location);
          const ref = query.get("ref");
          if (!at || !ref) throw new AttestationError(`the registry points ${pinned} at ${location}, which names no tag`);
          verifyGit(at.url, at.subdir, ref);
        } else {
          const bytes = proxied ? Buffer.from(await proxied.lib.fetchTarball(location, options.fetch ? { fetch: options.fetch } : {})) : await fetchTarball(location, options.fetch);
          verifyRelease({ module, version: pinned, bytes, byName: true }, ledger, source.key);
        }
      } else if (git) verifyGit(git.url, module, pinned);
      else await verifyOci(oci!, pinned);
      return undefined;
    } catch (e) {
      // Any other error refuses the pin as well: chant says the release could not be checked.
      if (!(e instanceof AttestationError) && !(e instanceof RegistryError) && !(e instanceof Error && (e.name === "OciError" || e.name === "RegistryError"))) throw e;
      return e.message;
    }
  };
  return { name: "modules.require", releases };
}

/** One line per refusal, naming the root, the call, the module, the version and why. */
export function refusalLines(root: string, refused: PinRefusal[]): string[] {
  return refused.map((r) => `refused: ${root}: ${r.call} (${r.file}) pins ${r.module} at ${r.version}, which modules.require: attested refuses: ${r.why}`);
}

/**
 * The check a stage runs on each root, or undefined when `modules.require`
 * checks nothing here. Reads the governing settings and keys once; a key that
 * cannot be read, or a missing HCL parser, is a ConfigError, since no root can
 * then be checked.
 */
export async function pinChecker(
  repo: string,
  checkout: ModulesSettings | undefined,
  base: string | undefined,
  trust: TrustedOptions = {},
  options: RequireOptions & { parser?: Hcl2Json } = {},
): Promise<((root: string) => Promise<{ refused: string[]; verified: string[] }>) | undefined> {
  const governing = await governingModules(repo, checkout, base, trust);
  let sources: CheckedSource[];
  try {
    sources = checkedSources(repo, governing);
  } catch (e) {
    if (e instanceof AttestationError) throw new ConfigError(`modules.require: attested cannot check any root: ${e.message}`);
    throw e;
  }
  if (sources.length === 0) return undefined;
  const parser = options.parser ?? (await loadHclParser("modules.require: attested reads each root's module pins"));
  const ledgers = options.ledgers ?? new Map<string, Ledger | undefined>();
  return async (root) => {
    const r = await checkRootPins(repo, root, sources, parser, { ...options, ledgers });
    return { refused: refusalLines(root, r.refused), verified: r.verified };
  };
}
