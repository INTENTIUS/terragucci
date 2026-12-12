/**
 * `terragucci init --binary choudoufu --records s3://<bucket>[/<prefix>]` for
 * a root whose only state block is a `cloud` block: the platform that held
 * its state is out of reach, so choudoufu keeps the estate's records in a
 * bucket the person names, and init writes the estate file that says so.
 *
 * Per such root init
 *
 *   - writes `estate.chdf.hcl` beside the root: the estate name and an `s3`
 *     record store. The sidecar is choudoufu's own form of a `live` block
 *     (`LiveSidecarFilename` in its configs package); the `cloud` block stays
 *     as it is, and choudoufu ignores it under a live configuration;
 *   - never edits an existing estate file or `live` block, and says so;
 *   - prints what `choudoufu live-check -json` still finds the root asking of
 *     the platform (`hosted_service`), each finding with file and line.
 *
 * The records bucket is the person's. The check reads it and creates or
 * changes nothing; a bucket that is missing or fails it stops init before
 * anything is written.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { planFile, type PlannedFile } from "@intentius/chant/planned-files";
import { bucketLines, checkStoreBucket, type LiveStore } from "@intentius/chant-lexicon-terraform/live-roots";
import { evaluateS3, type BucketReport, type BucketTarget } from "@intentius/chant/bucket-check";
import { ConfigError } from "./config";
import { hasLiveBlock, isJson, tfFiles } from "./detect";
import { TOOL_VERSIONS } from "./images";
import { installEngine, pathLine } from "./install";
import type { PolicyExec } from "./report/policy";
import { defaultPolicyExec } from "./report/policy";
import { directoryEstate, estateSlug, instanceEstateName, instanceRoot, instancesOf, rootDir } from "./root-config";

export { estateSlug };

/** The file name choudoufu reads as a `live` block's body. */
export const ESTATE_FILE = "estate.chdf.hcl";

/** One dependency on the hosted platform, as `choudoufu live-check -json` prints it under `hosted_service.findings`. */
export interface HostedFinding {
  kind: string;
  /** Relative to the checked directory. */
  file: string;
  line: number;
  address?: string;
  message: string;
  replacement?: string;
}

/** `s3://<bucket>[/<prefix>]`. */
export interface RecordsTarget {
  bucket: string;
  /** Written before `tofu-records/<estate>/` as the record store's `key_prefix`. */
  prefix?: string;
}

export function parseRecords(url: string): RecordsTarget {
  const m = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(url);
  if (!m) throw new ConfigError(`--records must be s3://<bucket>[/<prefix>], the S3 bucket that keeps the records; got "${url}"`);
  const prefix = (m[2] ?? "").replace(/^\/+|\/+$/g, "");
  if (prefix.split("/").some((seg) => seg === "" || seg === "." || seg === "..") && prefix !== "") throw new ConfigError(`--records prefix "${prefix}" has an empty or relative segment`);
  return { bucket: m[1]!, ...(prefix ? { prefix } : {}) };
}

/**
 * Every setting a records bucket needs, each with the command that sets it,
 * as chant's bucket check words them for a bucket that has none of them, so a
 * person can create the bucket from init's message alone.
 */
export function bucketSettingsLines(bucket: string, prefix: string): string[] {
  const none = evaluateS3({ versioning: {}, lifecycle: { Rules: [] }, publicAccessBlock: {} }, { bucket, namespaces: [prefix] });
  return none.map((f) => `  ${f.setting}: ${f.fix ?? f.found}`);
}

/** The estate file's text: the estate name (none when a flag names it per run), and an `s3` record store. */
export function estateFileText(estate: string | undefined, target: RecordsTarget, region: string): string {
  const lines = [
    "# Written by terragucci init. The records of this estate are in the bucket below; the cloud block in this directory configures nothing choudoufu runs.",
    ...(estate ? [`estate = "${estate}"`, ""] : [""]),
    'record_store "s3" {',
    `  bucket = "${target.bucket}"`,
    `  region = "${region}"`,
    ...(target.prefix ? [`  key_prefix = "${target.prefix}/tofu-records/${estate ?? "<estate>"}/"`] : []),
    "}",
  ];
  return `${lines.join("\n")}\n`;
}

/** A source with its comments blanked and every newline kept, so a line number is the file's. */
export function blankComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"])(#|\/\/).*$/gm, "$1");
}

/** What a root's Terraform files say about where its state is. */
export interface StateBlocks {
  cloud: boolean;
  backend: boolean;
  live: boolean;
}

export function stateBlocks(dir: string): StateBlocks {
  const out: StateBlocks = { cloud: false, backend: false, live: existsSync(join(dir, ESTATE_FILE)) };
  for (const f of tfFiles(dir)) {
    if (isJson(f)) {
      const text = readFileSync(f, "utf-8");
      if (/"cloud"\s*:/.test(text)) out.cloud = true;
      if (/"backend"\s*:/.test(text)) out.backend = true;
      continue;
    }
    const text = blankComments(readFileSync(f, "utf-8"));
    if (/^\s*cloud\s*\{/m.test(text)) out.cloud = true;
    if (/\bbackend\s+"[^"]+"\s*\{/.test(text)) out.backend = true;
    if (hasLiveBlock(text)) out.live = true;
  }
  return out;
}

/**
 * Where a `cloud` block picks its workspaces by tags: the file and line of the
 * `cloud` block that holds `workspaces { tags = ... }`. Undefined when no
 * block does. A block that names a workspace picks one, and nothing here reads it.
 */
export function cloudTags(dir: string): { file: string; line: number } | undefined {
  for (const f of tfFiles(dir)) {
    if (isJson(f)) continue;
    const text = blankComments(readFileSync(f, "utf-8"));
    for (const m of text.matchAll(/^[ \t]*cloud\s*\{/gm)) {
      let depth = 1;
      let i = (m.index ?? 0) + m[0].length;
      const start = i;
      for (; i < text.length && depth > 0; i++) {
        if (text[i] === "{") depth++;
        else if (text[i] === "}") depth--;
      }
      const body = text.slice(start, i);
      const ws = /\bworkspaces\s*\{([\s\S]*?)\}/.exec(body);
      if (ws && /^\s*tags\s*=/m.test(ws[1]!)) return { file: relative(dir, f).split("\\").join("/"), line: text.slice(0, m.index ?? 0).split("\n").length };
    }
  }
  return undefined;
}

/** One root of the cold start: its estate file, or why init left it. */
export interface ColdRoot {
  root: string;
  /** The estate name the file carries; absent when the root keeps what it had, and for a directory that runs as instances. */
  estate?: string;
  /** A directory that runs as several roots: each instance's estate name, which terragucci passes to the engine as `-estate=<name>` on plan and apply. The file names none. */
  instances?: { root: string; estate: string }[];
  file: string;
  status: "written" | "kept";
  /** Why an existing estate file or live block was left as it is. */
  reason?: string;
  /** What the root still asks of the platform; undefined when live-check printed no such section. */
  findings?: HostedFinding[];
}

/** The engine init ran live-check with, and where it came from. */
export interface EngineNote {
  source: "path" | "installed" | "would-install" | "unavailable";
  version?: string;
  dir?: string;
  /** The line that puts `dir` on the shell's path. */
  path?: string;
  /** Why it was not installed. */
  note?: string;
}

export interface ColdStartOptions {
  /** `--records`. */
  records?: string;
  env: NodeJS.ProcessEnv;
  dryRun?: boolean;
  /** `--no-bucket-check`. */
  bucketCheck?: boolean;
  /** Runs `choudoufu live-check -json`. When given, no engine is looked for or fetched. */
  liveExec?: PolicyExec;
  /** The bucket check, for a test. */
  check?: (target: BucketTarget, options: { namespaces: string[] }) => Promise<BucketReport>;
  /** Fetches the engine. Default `installEngine`. */
  fetchEngine?: (version: string) => Promise<string>;
  /** Whether `choudoufu` runs from the path. Default: `choudoufu version` exits 0. */
  onPath?: () => boolean;
}

export interface ColdStart {
  roots: ColdRoot[];
  files: PlannedFile[];
  engine?: EngineNote;
  /** The bucket check's lines. */
  bucket: string[];
  notes: string[];
  /** The binary to run choudoufu with, for the rest of init. */
  binary?: string;
}

const choudoufuOnPath = (): boolean => spawnSync("choudoufu", ["version"], { stdio: "ignore" }).status === 0;

/** The `hosted_service` section of a `live-check -json` document: undefined when the output is no JSON or has none. */
export function parseHosted(stdout: string): HostedFinding[] | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const hosted = (doc as { hosted_service?: { findings?: unknown } } | null)?.hosted_service;
  if (!hosted) return undefined;
  const list = Array.isArray(hosted.findings) ? hosted.findings : [];
  const out: HostedFinding[] = [];
  for (const f of list) {
    if (typeof f !== "object" || f === null) continue;
    const r = f as Record<string, unknown>;
    out.push({
      kind: typeof r.kind === "string" ? r.kind : "unknown",
      file: typeof r.file === "string" ? r.file : "",
      line: typeof r.line === "number" ? r.line : 0,
      ...(typeof r.address === "string" && r.address ? { address: r.address } : {}),
      message: typeof r.message === "string" ? r.message : "",
      ...(typeof r.replacement === "string" && r.replacement ? { replacement: r.replacement } : {}),
    });
  }
  return out;
}

/** One finding as a line, its file under the root: `root/main.tf:10 module_source module.vpc: message; instead: replacement`. */
export function findingLine(root: string, f: HostedFinding): string {
  const where = f.file ? `${root === "." ? "" : `${root}/`}${f.file}${f.line > 0 ? `:${f.line}` : ""}` : root;
  return `${where} ${f.kind}${f.address ? ` ${f.address}` : ""}: ${f.message}${f.replacement ? `; instead: ${f.replacement}` : ""}`;
}

/**
 * The cold-start step of init: find the roots whose only state block is
 * `cloud`, check the bucket, find the engine, ask it what each root still
 * needs, and plan each estate file. Refuses, before anything is written, a
 * root with no `--records` and a bucket that is missing or fails the check.
 */
export async function coldStart(repo: string, roots: readonly string[], o: ColdStartOptions): Promise<ColdStart | undefined> {
  const found = new Map<string, { root: string; dir: string; blocks: StateBlocks }>();
  for (const root of roots) {
    const rel = rootDir(repo, root);
    if (found.has(rel)) continue;
    const dir = join(repo, rel);
    const blocks = stateBlocks(dir);
    if (blocks.cloud && !blocks.backend) found.set(rel, { root: rel, dir, blocks });
  }
  if (found.size === 0) return o.records ? { roots: [], files: [], bucket: [], notes: ["--records is given and no root has only a cloud block, so it is not used"] } : undefined;

  const fresh = [...found.values()].filter((f) => !f.blocks.live);
  if (fresh.length > 0 && !o.records) {
    throw new ConfigError(`${fresh.map((f) => f.root).join(", ")} ${fresh.length === 1 ? "has" : "have"} only a cloud block, and choudoufu keeps its records in a bucket you name: add --records s3://<bucket>[/<prefix>]; init creates no bucket`);
  }
  // A cloud block that picks workspaces by tags says nothing of which ones the root had: instances names them.
  for (const f of fresh) {
    const tags = cloudTags(f.dir);
    if (tags && instancesOf(repo, f.root).length === 0) {
      throw new ConfigError(`${f.root === "." ? "" : `${f.root}/`}${tags.file}:${tags.line}: the cloud block picks workspaces by tags, so nothing says which workspaces, and so which estates, ${f.root} had; list the names in terragucci.yml, such as instances: { ${f.root}: [<name>, <name>] }, and run init again`);
    }
  }
  const target = o.records ? parseRecords(o.records) : undefined;
  if (target?.prefix) {
    const instanced = fresh.filter((f) => instancesOf(repo, f.root).length > 0).map((f) => f.root);
    if (instanced.length) throw new ConfigError(`--records names the prefix ${target.prefix}, and ${instanced.join(", ")} runs as instances, each under an estate named by a flag per run, which a fixed key_prefix cannot follow; name the bucket alone`);
  }
  const region = o.env.AWS_REGION ?? o.env.AWS_DEFAULT_REGION;
  if (fresh.length > 0 && !region) throw new ConfigError("--records needs the bucket's region, which the estate file's record_store carries; set it and run init again: export AWS_REGION=<the bucket's region>");

  const bucket: string[] = [];
  const notes: string[] = [];
  if (fresh.length > 0 && target) {
    if (o.bucketCheck === false) {
      notes.push(`bucket ${target.bucket} was not checked (--no-bucket-check)`);
    } else {
      const store: LiveStore = { kind: "s3", bucket: target.bucket, prefix: `${target.prefix ? `${target.prefix}/` : ""}tofu-records/`, source: "record_store" };
      const outcome = await checkStoreBucket(store, { region: region! }, o.env, o.check);
      if ("skipped" in outcome) {
        throw new ConfigError(`the records bucket s3://${target.bucket} cannot be used: ${outcome.skipped}. init creates and changes no bucket; create it in ${region} with these settings, then run init again:\n${bucketSettingsLines(target.bucket, store.prefix).join("\n")}`);
      }
      bucket.push(...bucketLines(`s3://${target.bucket}`, outcome));
      if (!outcome.checked.correct) throw new ConfigError(`the records bucket s3://${target.bucket} does not have every setting choudoufu needs; init changes no bucket, so set each and run init again:\n${bucketLines(`s3://${target.bucket}`, outcome).join("\n")}`);
    }
  }

  // The engine: the one on the path, else the release fetched for this machine (macOS or Linux).
  let binary = "choudoufu";
  let engine: EngineNote | undefined;
  if (!o.liveExec) {
    if ((o.onPath ?? choudoufuOnPath)()) {
      engine = { source: "path" };
    } else if (o.dryRun) {
      engine = { source: "would-install", version: TOOL_VERSIONS.choudoufu };
    } else {
      try {
        const dir = await (o.fetchEngine ?? ((v) => installEngine(v, o.env)))(TOOL_VERSIONS.choudoufu);
        binary = join(dir, "choudoufu");
        engine = { source: "installed", version: TOOL_VERSIONS.choudoufu, dir, path: pathLine(dir) };
      } catch (e) {
        engine = { source: "unavailable", version: TOOL_VERSIONS.choudoufu, note: (e as Error).message };
      }
    }
  }
  const exec = o.liveExec ?? defaultPolicyExec;

  const out: ColdRoot[] = [];
  const files: PlannedFile[] = [];
  for (const f of found.values()) {
    const file = relative(repo, join(f.dir, ESTATE_FILE)) || ESTATE_FILE;
    const base = { root: f.root, file };
    let findings: HostedFinding[] | undefined;
    if (!engine || engine.source === "path" || engine.source === "installed") {
      try {
        const r = await exec(binary, ["live-check", "-json", resolve(f.dir)], f.dir);
        findings = parseHosted(r.stdout);
      } catch {
        findings = undefined;
      }
    }
    if (f.blocks.live) {
      out.push({ ...base, status: "kept", reason: existsSync(join(f.dir, ESTATE_FILE)) ? `${ESTATE_FILE} is there` : "a live block is there", ...(findings ? { findings } : {}) });
      continue;
    }
    const names = instancesOf(repo, f.root);
    if (names.length > 0) {
      // One file for the directory, with no estate line: each instance's name reaches the engine as -estate on its own plan and apply.
      const instances = names.map((n) => ({ root: instanceRoot(f.root, n), estate: instanceEstateName(repo, f.root, n) }));
      for (const i of instances) checkName(i.root, i.estate);
      files.push(planFile(join(f.dir, ESTATE_FILE), estateFileText(undefined, target!, region!)));
      out.push({ ...base, status: "written", instances, ...(findings ? { findings } : {}) });
      continue;
    }
    const estate = directoryEstate(repo, f.root);
    checkName(f.root, estate);
    files.push(planFile(join(f.dir, ESTATE_FILE), estateFileText(estate, target!, region!)));
    out.push({ ...base, status: "written", estate, ...(findings ? { findings } : {}) });
  }
  return { roots: out, files, bucket, notes, ...(engine ? { engine } : {}), ...(binary !== "choudoufu" ? { binary } : {}) };
}

/** An estate name must fit the marker grammar; one that cannot is named with the root and the two ways out. */
function checkName(root: string, name: string): void {
  if (!/^[a-z][a-z0-9-]{0,127}$/.test(name)) throw new ConfigError(`${root}: the estate name ${JSON.stringify(name)} is outside the marker grammar (a lowercase letter, then lowercase letters, digits and "-", at most 128); set estate_prefix in terragucci.yml to a shorter name, or write the estate file by hand`);
}

/** init's lines for the cold start. */
export function coldLines(c: ColdStart): string[] {
  const lines: string[] = [...c.bucket.map((b) => `records bucket: ${b}`), ...c.notes.map((n) => `note: ${n}`)];
  const e = c.engine;
  if (e?.source === "installed") lines.push(`engine: fetched choudoufu ${e.version} into ${e.dir}; add it to your shell with ${e.path}`);
  else if (e?.source === "would-install") lines.push(`engine: choudoufu is not on the path; init would fetch ${e.version}`);
  else if (e?.source === "unavailable") lines.push(`engine: choudoufu is not on the path and could not be fetched (${e.note}), so what each root still asks of the platform is not reported; install it with terragucci install choudoufu ${e.version}`);
  for (const r of c.roots) {
    if (r.status === "kept") lines.push(`estate: ${r.root}: kept as it is, ${r.reason}; init never edits one`);
    else if (r.instances) {
      lines.push(`estate: ${r.root}: ${r.file} names no estate, and each instance runs under its own:`);
      for (const i of r.instances) lines.push(`estate: ${i.root}: ${i.estate} (passed as -estate=${i.estate} on its plan and apply)`);
    } else lines.push(`estate: ${r.root}: ${r.estate}, in ${r.file}`);
    if (r.findings === undefined) continue;
    if (r.findings.length === 0) lines.push(`platform: ${r.root}: live-check finds nothing in this root that still asks the platform for anything`);
    for (const f of r.findings) lines.push(`platform: ${findingLine(r.root, f)}`);
  }
  return lines;
}
